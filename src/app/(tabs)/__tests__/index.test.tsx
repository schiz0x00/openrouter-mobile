/**
 * Overview tab contracts: one current-window read feeds chart + stats;
 * error branches gate on `data === undefined`; the exhausted hero states
 * overage in words; volume deltas are bounded/neutral; zero spend demotes
 * money; a regular key renders one combined ManagementGate. The mock is
 * wire-faithful (rows projected onto requested metrics/dimension).
 */

import { act, fireEvent, screen } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import React from 'react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  AccessibilityInfo,
  AppState,
  Dimensions,
  Linking,
  Platform,
  StyleSheet,
} from 'react-native';

import { themes } from '@/theme/tokens';

import OverviewScreen from '@/app/(tabs)/index';
import { ApiError } from '@/lib/api/errors';
import {
  buildTimeRange,
  formatBucketReadout,
  formatPointRangeLabel,
  toApiTimestamp,
} from '@/lib/format/dates';
import { formatMoney } from '@/lib/format/numbers';
import { queryKeys } from '@/hooks/queryKeys';
import { nowBucketStart } from '@/hooks/queries';
import { useAnalyticsRangeStore } from '@/state/analyticsRange';
import {
  CLIPBOARD_CLEARED_MESSAGE,
  CLIPBOARD_CLEAR_ERROR_MESSAGE,
  useCredentialStore,
} from '@/state/credential';
import { saveCredential } from '@/lib/storage/vault';
import {
  givenApi,
  mockedOpenrouter,
  registerHarnessQueryClient,
  renderScreen,
  routerMock,
  setIsFocused,
  waitFor,
} from '@/testing/screen';
import { pinDateMidWeek } from '@/testing/midWeekDate';

type AnalyticsInput = {
  metrics: string[];
  dimensions?: string[];
  timeRange?: { start: string; end: string };
  /** Full wire contract, captured verbatim: a ranking that secretly sends a
   * granularity (or a per-bucket `groupLimit`) truncates per bucket and the
   * period total silently shrinks — the mock must not hide that by routing
   * on dimensions alone. */
  granularity?: string;
  limit?: number;
  groupLimit?: number;
  orderBy?: { field: string; direction: 'asc' | 'desc' };
};

const analyticsCalls: AnalyticsInput[] = [];

/** The current 7D window's start, as the screen passes it to the API. */
function currentWindowStart(): string {
  return toApiTimestamp(buildTimeRange('7d').start);
}

/** The empty-window remedy's label, derived from the range it opens: the
 * 90D span is 90–97 days by weekday anchor and time of day, never a hardcoded "90 days".
 * Anchored at the bucket start exactly as the screen derives it — the
 * unbucketed wall clock rounds the span up a day after midday UTC while
 * the bucketed window does not. */
function showNinetyDaysLabel(): string {
  const label = buildTimeRange('90d', nowBucketStart('90d')).label;
  return `Show ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

function showingNinetyDays(): string {
  const label = buildTimeRange('90d', nowBucketStart('90d')).label;
  return `Showing ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

/** A `/analytics/query` response, in the shape `useAnalytics` returns. */
function response(rows: Record<string, unknown>[], truncated = false) {
  return {
    data: {
      data: rows,
      metadata: { query_time_ms: 1, row_count: rows.length, truncated },
    },
  };
}

/**
 * Projects a fixture row onto the wire shape actually requested: the real
 * engine never returns an unrequested column, so a dropped metric reads
 * back absent exactly as on device.
 */
function projectRow(row: Record<string, unknown>, input: AnalyticsInput): Record<string, unknown> {
  const dimensions = input.dimensions ?? [];
  const keep = new Set<string>([...input.metrics, ...dimensions]);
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

type AnalyticsHandlers = {
  stats?: (input: AnalyticsInput) => Record<string, unknown>[];
  previous?: (input: AnalyticsInput) => Record<string, unknown>[];
  models?: (input: AnalyticsInput) => Record<string, unknown>[];
};

type RouteAnalyticsOptions = {
  /** `metadata.truncated` on the current-window stats read (its TruncationNote). */
  truncatedStats?: boolean;
  /** `metadata.truncated` on the top-models ranking read (its TruncationNote). */
  truncatedModels?: boolean;
};

/**
 * Routes the analytics reads by shape: only the ranking has a dimension,
 * only the previous-period read starts before the current window. A
 * handler may throw; `options` stages `truncated` per read.
 */
function routeAnalytics(handlers: AnalyticsHandlers, options: RouteAnalyticsOptions = {}) {
  analyticsCalls.length = 0;
  (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
    async (input: AnalyticsInput) => {
      analyticsCalls.push({
        metrics: [...input.metrics],
        dimensions: input.dimensions ? [...input.dimensions] : undefined,
        timeRange: input.timeRange,
        granularity: input.granularity,
        limit: input.limit,
        groupLimit: input.groupLimit,
        orderBy: input.orderBy ? { ...input.orderBy } : undefined,
      });
      if (input.dimensions?.includes('model')) {
        const rows = (handlers.models ?? (() => []))(input).map((row) => projectRow(row, input));
        return response(rows, options.truncatedModels ?? false);
      }
      const isPrevious = input.timeRange?.start !== currentWindowStart();
      if (isPrevious) {
        const handler = handlers.previous ?? handlers.stats;
        return response(handler ? handler(input).map((row) => projectRow(row, input)) : []);
      }
      const rows = (handlers.stats ?? (() => []))(input).map((row) => projectRow(row, input));
      return response(rows, options.truncatedStats ?? false);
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

/** A funded single-bucket stats row for the read's own window. */
function fundedRow(input: AnalyticsInput) {
  return {
    date__day: input.timeRange!.start,
    total_usage: 12.5,
    request_count: 7,
    tokens_prompt: 100,
    tokens_completion: 50,
  };
}

beforeEach(() => {
  // The credit figures are deliberately different from the key card's
  // percentages, so an assertion on "25%" can only be the cap meter.
  givenApi({
    fetchKeyInfo: KEY_FIXTURE,
    fetchCredits: { total_credits: 20, total_usage: 19 },
    fetchApiKeys: [],
  });
  useAnalyticsRangeStore.setState({ overviewRange: '7d', usageRange: '30d' });
});

describe('one analytics read feeds the chart and the stats', () => {
  it('plots a funded window even when the model ranking read fails', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => {
        throw new ApiError({ kind: 'server', message: 'Ranking unavailable.' });
      },
    });

    await renderScreen(<OverviewScreen />);

    // The chart is on screen with its own total...
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    // ...and the stat row, fed by the same read, is there too.
    expect(screen.getByText('Requests')).toBeTruthy();
    // The ranking section owns its own failure rather than hiding the rest.
    expect(screen.getByText('Ranking unavailable.')).toBeTruthy();
  });

  it('issues exactly one current-window analytics call and no series-only duplicate', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('No activity in this window')).toBeTruthy());

    const currentStatsCalls = analyticsCalls.filter(
      (call) =>
        !call.dimensions &&
        call.timeRange?.start === currentWindowStart() &&
        call.metrics.includes('request_count')
    );
    expect(currentStatsCalls).toHaveLength(1);
    // The old series query asked for `total_usage` alone over the same
    // window. That overlapping second poll must not come back.
    expect(analyticsCalls.filter((call) => call.metrics.length === 1)).toHaveLength(0);
  });

  it('does not restate the plotted range under the chart — the axis and freshness line carry it', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
    });

    await renderScreen(<OverviewScreen />);

    const startMs = buildTimeRange('7d').start.getTime();
    // The first..last plotted-bucket range must not restate under the chart.
    const expected = formatPointRangeLabel(startMs, startMs + 6 * 86_400_000);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    expect(screen.queryByText(expected)).toBeNull();
  });

  it('collapses a wholly empty window to one panel with a widen-the-period action', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 0,
          tokens_prompt: 0,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('No activity in this window')).toBeTruthy());
    expect(screen.getAllByText(showNinetyDaysLabel())).toHaveLength(1);
    // The three analytics sections collapsed into that one panel.
    expect(screen.queryByText('This period')).toBeNull();

    await fireEvent.press(screen.getByText(showNinetyDaysLabel()));
    await waitFor(() => expect(useAnalyticsRangeStore.getState().overviewRange).toBe('90d'));
    // Overview's scope only: Usage's window is untouched.
    expect(useAnalyticsRangeStore.getState().usageRange).toBe('30d');
  });
});

describe('retained data survives a failed background refetch', () => {
  it('keeps the balance figure when the credits refetch fails', async () => {
    let creditsCalls = 0;
    (mockedOpenrouter.fetchCredits as jest.Mock).mockImplementation(async () => {
      creditsCalls += 1;
      if (creditsCalls === 1) return { total_credits: 20, total_usage: 19 };
      throw new ApiError({ kind: 'server', message: 'Credits refresh failed.' });
    });
    routeAnalytics({});

    // A client owned by the test, so the background refetch can be driven
    // through the public query-cache API: invalidate the credits query
    // after its first successful load.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    // Registered for teardown-after-unmount in the setup's `afterEach`;
    // a `client.clear()` at the end of this test would destroy the queries
    // while still mounted and let their unmount reschedule gc timers on
    // orphans no later clear can reach (see `registerHarnessQueryClient`).
    registerHarnessQueryClient(client);
    await renderScreen(
      <QueryClientProvider client={client}>
        <OverviewScreen />
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('$19.00 of $20.00 used')).toBeTruthy());

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.credits('management', 1) });
    });

    await waitFor(() => expect(creditsCalls).toBeGreaterThan(1));
    // The figure stays — the stale freshness line reports the failed read,
    // the hero is not swapped for an ErrorState.
    expect(screen.getByText('$19.00 of $20.00 used')).toBeTruthy();
    expect(screen.queryByText('Credits refresh failed.')).toBeNull();
  });

  it('renders one screen-level ErrorState when every read fails on first load', async () => {
    const failure = new ApiError({ kind: 'server', message: 'Server exploded.' });
    (mockedOpenrouter.fetchCredits as jest.Mock).mockRejectedValue(failure);
    (mockedOpenrouter.fetchKeyInfo as jest.Mock).mockRejectedValue(failure);
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockRejectedValue(failure);
    routeAnalytics({
      stats: () => {
        throw failure;
      },
      models: () => {
        throw failure;
      },
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getAllByText('Try again')).toHaveLength(1));
    expect(screen.getAllByText('Server exploded.')).toHaveLength(1);
    expect(screen.queryByText('Key limits')).toBeNull();
    expect(screen.queryByText('Keys to watch')).toBeNull();
  });
});

describe('keys to watch', () => {
  function listKey(overrides: Record<string, unknown> = {}) {
    return {
      hash: 'hash-a',
      name: 'Alpha',
      label: '***…a',
      limit: 10,
      limit_remaining: 2,
      usage_daily: 1.2,
      disabled: false,
      expires_at: null,
      created_at: '2026-01-01T00:00:00Z',
      ...overrides,
    };
  }

  const CALM = 'No key is near its cap and none has spent today.';
  const UNKNOWN = 'Some keys did not report their figures.';

  it('lists near-cap keys and spenders, and counts the rest', async () => {
    givenApi({
      fetchApiKeys: [
        listKey(),
        listKey({ hash: 'hash-b', name: 'Beta', limit: null, usage_daily: 5 }),
        listKey({ hash: 'hash-c', name: 'Gamma', limit_remaining: null, usage_daily: null }),
        listKey({ hash: null, name: 'Delta', limit: null, usage_daily: 2 }),
        listKey({ hash: 'hash-e', name: 'Epsilon', limit: null, usage_daily: 0.25 }),
      ],
    });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() =>
      expect(screen.getByLabelText('Alpha, $1.20 today, $2.00 left, near its cap')).toBeTruthy()
    );
    expect(screen.getByLabelText('Beta, $5.00 today')).toBeTruthy();
    expect(screen.getByLabelText('Delta, $2.00 today')).toBeTruthy();
    expect(screen.queryByText('Epsilon')).toBeNull();
    expect(screen.getByText('1 more key is near its cap or has spent today.')).toBeTruthy();
    expect(screen.getByText(UNKNOWN)).toBeTruthy();
    expect(screen.getByText('Today means the current UTC day.')).toBeTruthy();
    expect(screen.queryByText('Key limits')).toBeNull();
    expect(screen.queryByText(CALM)).toBeNull();
    // A hash-less row is not a button.
    await fireEvent.press(screen.getByText('Delta'));
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('says a figure is missing rather than showing zero', async () => {
    givenApi({ fetchApiKeys: [listKey({ limit_remaining: null })] });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() =>
      expect(screen.getByLabelText('Alpha, $1.20 today, Amount left not reported')).toBeTruthy()
    );
    expect(screen.getByText(UNKNOWN)).toBeTruthy();
  });

  it('opens a key once on a double tap', async () => {
    givenApi({ fetchApiKeys: [listKey()] });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    const name = await waitFor(() => screen.getByText('Alpha'));
    await fireEvent.press(name);
    await fireEvent.press(name);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/key/[hash]',
      params: { hash: 'hash-a' },
    });
  });

  it.each([
    ['all figures are known', [listKey({ limit_remaining: 9, usage_daily: 0 })], CALM],
    ['today is unreported', [listKey({ limit: null, usage_daily: null })], UNKNOWN],
    ['no key is active', [listKey({ disabled: true })], 'There are no active keys.'],
  ])('summarises the list when %s', async (_name, keys, line) => {
    givenApi({ fetchApiKeys: keys });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText(line)).toBeTruthy());
    if (line !== CALM) expect(screen.queryByText(CALM)).toBeNull();
  });

  it('limits the calm line to the loaded keys at a full page', async () => {
    givenApi({
      fetchApiKeys: Array.from({ length: 100 }, (_, index) =>
        listKey({ hash: `hash-${index}`, limit: null, usage_daily: 0 })
      ),
    });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() =>
      expect(
        screen.getByText('No loaded key is near its cap and none has spent today.')
      ).toBeTruthy()
    );
    expect(screen.getByText('This list may be incomplete: only 100 keys are loaded.')).toBeTruthy();
    expect(screen.queryByText(CALM)).toBeNull();
  });

  it('keeps a failed list read inside the section', async () => {
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'Key list failed.' })
    );
    routeAnalytics({ stats: (input) => [fundedRow(input)] });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Key list failed.')).toBeTruthy());
    expect(screen.getByText('Keys to watch')).toBeTruthy();
    expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();
    expect(screen.queryByText(CALM)).toBeNull();
  });

  it('keeps an offline list read inside the section beside settled figures', async () => {
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    routeAnalytics({ stats: (input) => [fundedRow(input)] });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByLabelText('Loading keys to watch')).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      await waitFor(() => expect(screen.getByText('You are offline.')).toBeTruthy());
      expect(screen.queryByLabelText('Loading keys to watch')).toBeNull();
      expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('drops a key that was disabled once the list is re-read', async () => {
    givenApi({ fetchApiKeys: [listKey()] });
    routeAnalytics({});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    registerHarnessQueryClient(client);
    await renderScreen(
      <QueryClientProvider client={client}>
        <OverviewScreen />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByText('Alpha')).toBeTruthy());

    givenApi({ fetchApiKeys: [listKey({ disabled: true })] });
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.apiKeys('management', 1) });
    });

    await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull());
  });

  it('requests the list only after the hero settles or the fallback fires', async () => {
    jest.useFakeTimers();
    try {
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        () => new Promise(() => undefined)
      );
      (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();

      await renderScreen(<OverviewScreen />);
      await act(async () => {
        jest.advanceTimersByTime(2_000);
      });
      expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(1_500);
      });
      expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('never requests the list for a regular key, which keeps its limits card', async () => {
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() => expect(screen.getByText(KEY_FIXTURE.label)).toBeTruthy());
    expect(screen.getByText('Key limits')).toBeTruthy();
    expect(screen.queryByText('Keys to watch')).toBeNull();
    expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();
  });
});

describe('the exhausted-balance hero', () => {
  it('states the overage in words and overflows the meter when usage passes purchased credits', async () => {
    givenApi({ fetchCredits: { total_credits: 20, total_usage: 20.48 } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('$20.48 of $20.00 used')).toBeTruthy());
    // formatMoney's sub-dollar band renders four decimals, by design.
    expect(screen.getByText(/\$0\.48 over purchased credits/)).toBeTruthy();
    expect(screen.getByTestId('progress-overflow')).toBeTruthy();
    expect(screen.getByText('Left')).toBeTruthy();
  });

  it('says no credits were purchased for a reported 0/0 balance, with no meter', async () => {
    givenApi({ fetchCredits: { total_credits: 0, total_usage: 0 } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('No credits purchased')).toBeTruthy());
    expect(screen.queryByText('$0.00 of $0.00 used')).toBeNull();
    expect(screen.queryByText(/Credits used —/)).toBeNull();
    expect(screen.getByText(/Free models draw on a daily allowance/)).toBeTruthy();
  });

  it('distinguishes exactly-exhausted from over-limit: no overage line, no overflow', async () => {
    givenApi({ fetchCredits: { total_credits: 20, total_usage: 20 } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('$20.00 of $20.00 used')).toBeTruthy());
    expect(screen.queryByText(/over purchased credits/)).toBeNull();
    expect(screen.queryByTestId('progress-overflow')).toBeNull();
  });
});

describe('bounded, neutral volume deltas', () => {
  it('shows the absolute previous figure instead of a huge percent off a small base', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 34288,
          tokens_prompt: 5_000_000_000,
          tokens_completion: 110_000_000,
        },
      ],
      previous: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 366,
          tokens_prompt: 366,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('from 366 requests')).toBeTruthy());
    expect(screen.getByText('from 366 tok')).toBeTruthy();
    expect(screen.queryByText(/9294/)).toBeNull();
    expect(screen.queryByText(/41937/)).toBeNull();
  });

  it('shows a percent delta when the previous base is meaningful', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 21000,
          tokens_prompt: 2_000_000,
          tokens_completion: 0,
        },
      ],
      previous: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 20000,
          tokens_prompt: 2_000_000,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText(/↑ 5(\.0)?%/)).toBeTruthy());
  });

  it('drops the delta when a refetch of the same previous window settles genuinely empty', async () => {
    // The settled-previous pair must clear on a newly settled *empty*
    // previous window, not keep the stale non-empty summary eligible for
    // the delta. Sequence: previous settles non-empty (delta visible),
    // then the same window is refetched and genuinely returns nothing —
    // the delta must disappear.
    let previousSettledEmpty = false;
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 34288,
          tokens_prompt: 5_000_000_000,
          tokens_completion: 110_000_000,
        },
      ],
      previous: (input) =>
        previousSettledEmpty
          ? []
          : [
              {
                date__day: input.timeRange!.start,
                total_usage: 0,
                request_count: 366,
                tokens_prompt: 366,
                tokens_completion: 0,
              },
            ],
    });

    // A client owned by the test, so the same-window refetch can be driven
    // through the public query-cache API (the credits-refetch precedent).
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    registerHarnessQueryClient(client);
    await renderScreen(
      <QueryClientProvider client={client}>
        <OverviewScreen />
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('from 366 requests')).toBeTruthy());

    previousSettledEmpty = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['analytics', 'query'] });
    });

    await waitFor(() => expect(screen.queryByText('from 366 requests')).toBeNull());
    expect(screen.queryByText('from 366 tok')).toBeNull();
  });
});

describe('zero-spend demotion', () => {
  it('promotes tokens to the display slot and ranks models by tokens', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 100,
          tokens_prompt: 5_000_000_000,
          tokens_completion: 110_000_000,
        },
      ],
      models: () => [
        {
          model: 'anthropic/claude-sonnet-4.5',
          total_usage: 0,
          request_count: 10,
          tokens_prompt: 3_000_000_000,
          tokens_completion: 0,
        },
        {
          model: 'openai/gpt-x',
          total_usage: 0,
          request_count: 5,
          tokens_prompt: 1_000_000_000,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('All requests free in this window')).toBeTruthy());
    // The ranking is a separate request, so it can land after the totals.
    await waitFor(() =>
      expect(screen.getByText('Ranked by tokens — no spend in this window')).toBeTruthy()
    );
    // Tokens take the chart's display slot.
    expect(screen.getAllByText('5.11B').length).toBeGreaterThan(0);
    // The section title follows the swap instead of promising spend.
    expect(screen.getByText('Tokens in this window')).toBeTruthy();
    expect(screen.queryByText('Spend over time')).toBeNull();
    expect(screen.queryByText('$0.00 total')).toBeNull();
    // The ranking re-values onto tokens instead of a $0.00 / 0% wall.
    expect(screen.getByText('Ranked by tokens — no spend in this window')).toBeTruthy();
    expect(screen.getAllByText('3B').length).toBeGreaterThan(0);
    expect(screen.getByText(/claude-sonnet/)).toBeTruthy();
  });
});

describe('a regular key sees its own limits and exactly one gate', () => {
  it('renders one combined ManagementGate after Key limits', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    // The regular-key hero keeps its honest caption...
    await waitFor(() =>
      expect(screen.getByText('All-time spend on this key — not your account balance')).toBeTruthy()
    );
    // ...Key limits (the content a regular key can use) render...
    expect(screen.getByText('25%', { hidden: true })).toBeTruthy();
    // ...and the missing capabilities are named by exactly one gate.
    expect(screen.getAllByText('Create a Management key')).toHaveLength(1);
    expect(screen.getAllByText('Paste a Management key')).toHaveLength(1);
    // The combined gate lists BOTH missing capabilities — balance and
    // analytics — not just the first one the ternary happened to pick.
    expect(screen.getByText('Account balance and history need a Management key')).toBeTruthy();
    expect(screen.getByText('Usage analytics needs a Management key')).toBeTruthy();
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });
});

/**
 * The §7.2 key card — the cap meter's windowed numerator, the `limit_reset`
 * countdown and the free-model counter.
 */
describe('the key card states the cap, its reset and the free-model allowance', () => {
  it('measures the cap against the reset window, not the key lifetime', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    // $10 cap, $7.50 remaining => 25% of the window used. Lifetime usage is
    // ($4.50 lifetime usage would read 45%.)
    await waitFor(() => expect(screen.getByText('25%', { hidden: true })).toBeTruthy());
    expect(screen.getByText('Used against a $10.00 cap', { hidden: true })).toBeTruthy();
    expect(screen.getByText('$7.50 left')).toBeTruthy();
    expect(screen.getByText('UTC day')).toBeTruthy();
  });

  it('counts down to the next reset', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() => expect(screen.getByText(/^Resets in /)).toBeTruthy());
  });

  it('gives the free-model allowance the same mini-meter treatment as the spend cap', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    // The spread is AT-hidden when the meter renders (its count folds
    // into the meter's label — one stop, not three), so sighted-text
    // lookups here include hidden elements.
    await waitFor(() =>
      expect(
        screen.getByText('Free-model requests today', { includeHiddenElements: true })
      ).toBeTruthy()
    );
    expect(screen.getByText('12 of 50 left', { includeHiddenElements: true })).toBeTruthy();
    expect(
      screen.getByText('Free models draw on this daily allowance instead of your credits.')
    ).toBeTruthy();
  });

  it('says a cap with no reset period does not refill', async () => {
    givenApi({ fetchKeyInfo: { ...KEY_FIXTURE, limit_reset: null } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() => expect(screen.getByText('Does not reset automatically')).toBeTruthy());
  });

  it('shows an unresolvable cadence verbatim rather than guessing a boundary', async () => {
    givenApi({ fetchKeyInfo: { ...KEY_FIXTURE, limit_reset: 'quarterly' } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() => expect(screen.getByText('Resets: quarterly')).toBeTruthy());
  });

  it('states the uncapped warning once, as the meter, and makes the remedy a real row', async () => {
    givenApi({
      fetchKeyInfo: { ...KEY_FIXTURE, limit: null, limit_remaining: null },
    });
    routeAnalytics({});
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    // Exactly one visible statement of the missing cap — the meter's own
    // ("No spend cap" / "No limit" wording is the meter's, Display-owned);
    // no chip or icon repeats it.
    await waitFor(() => expect(screen.getAllByText(/^(No spend cap|No limit)$/).length).toBe(1));
    // KEY_FIXTURE is free-tier: its free-model requests draw on the daily
    // allowance instead of credits, so the consequence is bounded by that
    // allowance — "bills the account" would contradict the free-model note
    // rendered in the same card.
    expect(
      screen.getByText(
        "A runaway loop burns through today's free allowance instead of your credits."
      )
    ).toBeTruthy();
    expect(screen.queryByText('A runaway loop bills the account until you notice.')).toBeNull();
    expect(screen.queryByText(/blast radius/)).toBeNull();
    // No meter track for "no limit": the free-quota mini-meter is the only
    // track on screen.
    expect(screen.getAllByTestId('progress-track')).toHaveLength(1);

    await fireEvent.press(screen.getByText('Set a limit at openrouter.ai/settings/keys'));
    expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/keys');
    openURL.mockRestore();
  });

  it('collapses the all-zero Today/Week/Month trio to one line', async () => {
    givenApi({
      fetchKeyInfo: { ...KEY_FIXTURE, usage_daily: 0, usage_weekly: 0, usage_monthly: 0 },
    });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(screen.getByText('No spend today, this week or this month')).toBeTruthy()
    );
    expect(screen.queryByText('Today')).toBeNull();
  });
});

/**
 * The connect prompt's one action: pressing it must route to /connect.
 */
describe('a range switch keeps the previous window on its own axis', () => {
  it('does not rebase placeholder rows onto the new window grid', async () => {
    // While the new window loads, the previous window's rows are served as
    // placeholder data. Rebuilding the series against the *new* grid clamps
    // every out-of-window bucket into the new first bucket — fabricating
    // the first point, the peak date and the plotted range. The rendered
    // series must stay the previous window's, on its own axis.
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());

    // The plotted-range micro line under the chart is gone (the TickAxis and
    // the freshness suffix carry the window now), so the frozen window's
    // identity is pinned through the freshness suffix instead.
    expect(screen.getByText(new RegExp(buildTimeRange('7d').label))).toBeTruthy();

    // The next window never answers, parking the screen in placeholder data.
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    await fireEvent.press(screen.getByText('30D'));

    await waitFor(
      () => {
        // The headed sections carry the state in their scope slot now; the
        // separate "Showing previous window" notes are gone.
        expect(
          screen.getAllByText('Previous window', { includeHiddenElements: true }).length
        ).toBeGreaterThan(0);
        expect(screen.queryByText('Showing previous window')).toBeNull();
        // Still the previous window's total and window label...
        expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();
        expect(screen.getByText(new RegExp(buildTimeRange('7d').label))).toBeTruthy();
        // ...not the new window's label with the old total clamped into it.
        expect(screen.queryByText(new RegExp(buildTimeRange('30d').label))).toBeNull();
      },
      { timeout: 5_000 }
    );
  });

  it('gives the key-label gutter a logical margin, not a physical one', async () => {
    // In RTL the label sits at the inline-start edge; a physical
    // `marginRight` would collapse the gutter between label and figure.
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    const label = await waitFor(() => screen.getByText(KEY_FIXTURE.label));
    const style = StyleSheet.flatten(label.props.style as never) as Record<string, unknown>;
    expect(style.marginEnd).toBe(12);
    expect(style.marginRight).toBeUndefined();
  });
});

describe('the connect prompt offers a way to connect', () => {
  it('opens the connect screen from the disconnected state', async () => {
    await renderScreen(<OverviewScreen />, { tier: null });

    const action = await waitFor(() => screen.getByText('Connect a key'));
    await fireEvent.press(action);

    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });
});

describe('overview pull-to-refresh gating and remedies', () => {
  function refreshControlOf() {
    const root = screen.getByTestId('overview-screen');
    return (
      root.props as {
        refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
      }
    ).refreshControl;
  }

  it('offers Add credits from the exhausted hero and opens the credits page', async () => {
    givenApi({ fetchCredits: { total_credits: 20, total_usage: 20.48 } });
    routeAnalytics({});
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText('$20.48 of $20.00 used')).toBeTruthy());
      await fireEvent.press(screen.getByText('Add credits at openrouter.ai/settings/credits'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/credits');
    } finally {
      openURL.mockRestore();
    }
  });

  it('hides the This period header when the analytics read fails first-load', async () => {
    routeAnalytics({
      stats: () => {
        throw new ApiError({ kind: 'server', message: 'Stats unavailable.' });
      },
    });
    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText('Stats unavailable.')).toBeTruthy());
    expect(screen.queryByText('This period')).toBeNull();
  });

  it('does not fire management-only refetches on pull for a regular key', async () => {
    routeAnalytics({});
    await renderScreen(<OverviewScreen />, { tier: 'regular' });
    await waitFor(() =>
      expect(screen.getByText('All-time spend on this key — not your account balance')).toBeTruthy()
    );
    (mockedOpenrouter.fetchCredits as jest.Mock).mockClear();
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockClear();

    const control = refreshControlOf();
    expect(typeof control?.props.onRefresh).toBe('function');
    control?.props.onRefresh?.();
    // Let the gated refresh settle, then prove nothing management-only fired.
    await act(async () => {});
    expect(mockedOpenrouter.fetchCredits).not.toHaveBeenCalled();
    expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
  });

  it('still refetches management queries on pull for a management key', async () => {
    routeAnalytics({});
    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText('Left')).toBeTruthy());
    (mockedOpenrouter.fetchCredits as jest.Mock).mockClear();

    refreshControlOf()?.props.onRefresh?.();
    await waitFor(() => expect(mockedOpenrouter.fetchCredits).toHaveBeenCalled());
  });

  it('releases the pull latch while offline, then refetches again after reconnect', async () => {
    routeAnalytics({});
    // Seed the vault and stub the probe fetch to fail as a transport error:
    // without a secret `verify()` settles the store to disconnected and the
    // screen leaves the branch under test, and a bare fetch rejection is
    // what a real offline probe looks like (non-auth, so the credential —
    // and its data — stay on screen).
    await saveCredential('sk-or-v1-test-secret', {
      label: 'sk-or-v1-test…test',
      tier: 'management',
      userId: 'user_1',
    });
    const originalFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => {
      throw new TypeError('Network request failed');
    });
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText('Left')).toBeTruthy());

      // Offline, the observer refetches pause and their promises never settle;
      // the latch must still release (`settleOrPaused`) instead of wedging the
      // spinner — and the re-entry guard — for the rest of the session.
      onlineManager.setOnline(false);
      try {
        refreshControlOf()?.props.onRefresh?.();
        await waitFor(() => expect(refreshControlOf()?.props.refreshing).toBe(false));
      } finally {
        onlineManager.setOnline(true);
      }

      // Paused queries resume on reconnect; let that settle, then prove a
      // fresh pull acts (the latch really was released, not just the spinner).
      await waitFor(() => expect(mockedOpenrouter.fetchCredits).toHaveBeenCalled());
      await act(async () => {});
      (mockedOpenrouter.fetchCredits as jest.Mock).mockClear();

      refreshControlOf()?.props.onRefresh?.();
      await waitFor(() => expect(mockedOpenrouter.fetchCredits).toHaveBeenCalled());
    } finally {
      (globalThis as { fetch: unknown }).fetch = originalFetch;
    }
  });
});

/**
 * Round-5 honesty pins: unreported spend, the trimmed trailing bucket,
 * the ranking wire contract, singular nouns, the double-tap latch, the
 * exhausted-with-$0-purchased meter, and focus after a self-destroying remedy.
 */
describe('reporting honesty: wire contract, truncation and remedies', () => {
  it('pins the top-models ranking wire contract: no granularity, limit 7, orderBy total_usage', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => [{ model: 'anthropic/claude-sonnet-4.5', total_usage: 12.5, request_count: 7 }],
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    await waitFor(() =>
      expect(analyticsCalls.some((call) => call.dimensions?.includes('model'))).toBeTruthy()
    );

    const modelCalls = analyticsCalls.filter((call) => call.dimensions?.includes('model'));
    const ranking = modelCalls.at(-1);
    expect(ranking?.granularity).toBeUndefined();
    expect(ranking?.limit).toBe(7);
    expect(ranking?.groupLimit).toBeUndefined();
    expect(ranking?.orderBy).toEqual({ field: 'total_usage', direction: 'desc' });
    // Exact metric lists, as literals (not the exported constants): dropping
    // `tokens_completion` from MODEL_METRICS or `reasoning_tokens` from
    // OVERVIEW_STAT_METRICS must fail here — row projection means the
    // fixtures can no longer hand the dropped column back to mask it.
    expect(ranking?.metrics).toEqual([
      'total_usage',
      'request_count',
      'tokens_prompt',
      'tokens_completion',
      // Server-reported token total, so a tokens_total-only account can
      // populate the model-breakdown token figures through the real wire
      // projection (mirrors the stat read below).
      'tokens_total',
    ]);
    // Contrast: the series read DOES send its bucket granularity.
    const seriesCall = analyticsCalls.find(
      (call) => !call.dimensions && call.timeRange?.start === currentWindowStart()
    );
    expect(seriesCall?.granularity).toBe('day');
    expect(seriesCall?.metrics).toEqual([
      'total_usage',
      'request_count',
      'tokens_prompt',
      'tokens_completion',
      // Server-reported token total, so a tokens_total-only account can
      // populate the Tokens tile through the real wire projection.
      'tokens_total',
      'reasoning_tokens',
      // `byok_usage` rides along so `summarizeRows`' free-spend gate can
      // engage its BYOK limb (a BYOK-only window must not read as free).
      'byok_usage',
    ]);
  });

  it('renders the stats TruncationNote when the stats read reports truncated', async () => {
    routeAnalytics(
      {
        stats: (input) => [fundedRow(input)],
        models: () => [
          { model: 'anthropic/claude-sonnet-4.5', total_usage: 12.5, request_count: 7 },
        ],
      },
      { truncatedStats: true }
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());
    // Exactly one capped-total note — the stats one under the stat tiles.
    await waitFor(() =>
      expect(screen.getAllByText(/capped this breakdown at the largest groups/)).toHaveLength(1)
    );
    expect(screen.getAllByText('Partial total')).toHaveLength(1);
  });

  it('renders the top-models TruncationNote when the ranking read reports truncated', async () => {
    routeAnalytics(
      {
        stats: (input) => [fundedRow(input)],
        models: () => [
          { model: 'anthropic/claude-sonnet-4.5', total_usage: 12.5, request_count: 7 },
        ],
      },
      { truncatedModels: true }
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());
    // Exactly one capped-total note — the ranking one under Top models.
    await waitFor(() =>
      expect(screen.getAllByText(/capped this breakdown at the largest groups/)).toHaveLength(1)
    );
    expect(screen.getAllByText('Partial total')).toHaveLength(1);
  });

  it('renders both TruncationNotes when both reads report truncated', async () => {
    routeAnalytics(
      {
        stats: (input) => [fundedRow(input)],
        models: () => [
          { model: 'anthropic/claude-sonnet-4.5', total_usage: 12.5, request_count: 7 },
        ],
      },
      { truncatedStats: true, truncatedModels: true }
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());
    await waitFor(() =>
      expect(screen.getAllByText(/capped this breakdown at the largest groups/)).toHaveLength(2)
    );
    expect(screen.getAllByText('Partial total')).toHaveLength(2);
  });

  it('reports spend as not reported — never free/$0 — when the spend column is absent', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          // No total_usage column: the server omits a metric it has no data for.
          request_count: 5,
          tokens_prompt: 1000,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() =>
      expect(screen.getByText('Spend was not reported for this window')).toBeTruthy()
    );
    expect(screen.queryByText('All requests free in this window')).toBeNull();
    expect(screen.queryByText(/Nothing was billed/)).toBeNull();
    // The stat row still reports what WAS measured, with cost honestly blank.
    expect(screen.getByText('Spend not reported')).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('shows a single ranking error below the collapsed empty panel when an empty window’s models read fails', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 0,
          tokens_prompt: 0,
          tokens_completion: 0,
        },
      ],
      models: () => {
        throw new ApiError({ kind: 'server', message: 'Ranking unavailable.' });
      },
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('No activity in this window')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Ranking unavailable.')).toHaveLength(1));
    expect(screen.queryByText('This period')).toBeNull();
  });

  it('singularises count nouns at 1 in the previous-period detail and the free-spend line', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 1,
          tokens_prompt: 10,
          tokens_completion: 0,
        },
      ],
      previous: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 1,
          tokens_prompt: 1,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('1 request · $0.00 spend')).toBeTruthy());
    expect(screen.queryByText('1 requests')).toBeNull();
  });

  it('does not stack a duplicate detail screen on a rapid double-tap of a ranked model', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => [{ model: 'anthropic/claude-sonnet-4.5', total_usage: 12.5, request_count: 7 }],
    });

    await renderScreen(<OverviewScreen />);
    const row = await waitFor(() => screen.getByText(/claude-sonnet/));

    (routerMock.push as jest.Mock).mockClear();
    await fireEvent.press(row);
    await fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'anthropic/claude-sonnet-4.5' },
    });
  });

  it('renders a full meter (not a dash) for an exhausted balance with $0 purchased', async () => {
    givenApi({ fetchCredits: { total_credits: 0, total_usage: 5 } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('$5.00 of $0.00 used')).toBeTruthy());
    expect(screen.getAllByTestId('progress-track').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('progress-overflow')).toBeNull();
  });

  it('moves focus to the chart section and announces after the Show-last-90-days remedy', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 0,
          tokens_prompt: 0,
          tokens_completion: 0,
        },
      ],
    });
    const focusSpy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus');
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText('No activity in this window')).toBeTruthy());
      focusSpy.mockClear();
      announceSpy.mockClear();

      await fireEvent.press(screen.getByText(showNinetyDaysLabel()));

      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      // Exact announce sequence: the remedy's own announce, then the
      // range-switch settle announce — and no generic "Showing previous
      // window while the new range loads" in between (the suppression ref,
      // set by the remedy press, was consumed-and-skipped by the
      // range-switch effect before it could announce). The settle text's
      // day count is window-anchored, so it is matched by shape.
      await waitFor(() => expect(announceSpy.mock.calls.length).toBe(2), { timeout: 5_000 });
      const announced = announceSpy.mock.calls.map(([message]) => String(message));
      expect(announced).toHaveLength(2);
      expect(announced[0]).toBe(showingNinetyDays());
      // Exact, not shape-matched: the settle announce must name the same
      // bucketed span as the remedy's own announce and the freshness
      // suffix — the pre-fix wall-clock derivation disagreed by a day
      // after midday UTC while this regex stayed green at any hour.
      expect(announced[1]).toBe(
        `Now showing the ${buildTimeRange('90d', nowBucketStart('90d')).label} trend`
      );
      expect(
        screen.getByText(new RegExp(`· ${buildTimeRange('90d', nowBucketStart('90d')).label}`))
      ).toBeTruthy();
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('states the tier-honest disconnected promise and the shared headline', async () => {
    await renderScreen(<OverviewScreen />, { tier: null });

    await waitFor(() => expect(screen.getByText('No account connected')).toBeTruthy());
    expect(screen.getByText(/A Management key unlocks your balance/)).toBeTruthy();
    expect(screen.queryByText(/becomes your balance/)).toBeNull();
  });
});

describe('trimmed current week (90D)', () => {
  beforeEach(pinDateMidWeek);
  afterEach(() => jest.useRealTimers());

  function route90d(
    handler: (input: AnalyticsInput, isCurrent: boolean) => Record<string, unknown>[]
  ) {
    const currentStart = toApiTimestamp(buildTimeRange('90d', nowBucketStart('90d')).start);
    routeAnalytics({
      stats: (input) => handler(input, input.timeRange?.start === currentStart),
    });
  }

  function trailingDayIso(): string {
    return new Date(
      buildTimeRange('90d', nowBucketStart('90d')).end.getTime() - 86_400_000
    ).toISOString();
  }

  it('shows the partial current week instead of "nothing billed" when only it carried spend', async () => {
    useAnalyticsRangeStore.setState({ overviewRange: '90d' });
    route90d((input, isCurrent) =>
      isCurrent
        ? [
            {
              date__day: trailingDayIso(),
              total_usage: 42,
              request_count: 3,
              tokens_prompt: 100,
              tokens_completion: 0,
            },
          ]
        : []
    );

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Current week to date shows spend')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(screen.getByText(/in the current partial week/)).toBeTruthy();
    // The period stats describe the same spend and stay on screen.
    expect(screen.getByText('This period')).toBeTruthy();
    expect(screen.queryByText('No activity in this window')).toBeNull();
    expect(screen.queryByText(/Nothing was billed/)).toBeNull();
  });

  it('rates burn over the same window the total covers, trimmed bucket included', async () => {
    useAnalyticsRangeStore.setState({ overviewRange: '90d' });
    route90d((input, isCurrent) =>
      isCurrent
        ? [
            {
              date__day: input.timeRange!.start,
              total_usage: 70,
              request_count: 7,
              tokens_prompt: 100,
              tokens_completion: 0,
            },
            {
              date__day: trailingDayIso(),
              total_usage: 30,
              request_count: 3,
              tokens_prompt: 100,
              tokens_completion: 0,
            },
          ]
        : []
    );

    await renderScreen(<OverviewScreen />);

    // windowTotal $100 over the whole elapsed window (whose exact length
    // floors to week boundaries, hence computed here rather than hardcoded).
    // The old completed-buckets-only mean understated this (it excluded the $30).
    await waitFor(() => expect(screen.getByText(/\$100\.00 total/)).toBeTruthy(), {
      timeout: 5_000,
    });
    // The screen's window is bucket-anchored (useOverviewAnalytics), so the
    // expectation must anchor the same way rather than at raw `now`.
    const range90 = buildTimeRange('90d', nowBucketStart('90d'));
    const elapsedDays = (range90.end.getTime() - range90.start.getTime()) / 86_400_000;
    const expectedRateText = `~${formatMoney(100 / elapsedDays)}/day`;
    const expectedRate = new RegExp(expectedRateText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    expect(screen.getByText(expectedRate)).toBeTruthy();
    expect(screen.getByText(/Incl\. current week to date/)).toBeTruthy();
    // Weekly peaks are labelled as weeks, in the chart's a11y summary.
    expect(screen.queryAllByLabelText(/week of/).length).toBeGreaterThan(0);
  });
});

/**
 * Net-negative rankings keep their spend figures, the
 * disconnected/checking branches surface the credential error, paused
 * first-load sections say "offline" instead of pulsing forever, and the
 * initial skeleton keeps its headings reachable under one loading label.
 */
describe('ranking, credential and offline edge cases', () => {
  it('keeps spend values for a net-negative ranking — no by-tokens claim', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: -11,
          request_count: 11,
          tokens_prompt: 10_099,
          tokens_completion: 0,
        },
      ],
      models: () => [
        {
          model: 'anthropic/refunded-a',
          total_usage: -1,
          request_count: 2,
          tokens_prompt: 100,
          tokens_completion: 0,
        },
        {
          model: 'openai/refunded-b',
          total_usage: -10,
          request_count: 9,
          tokens_prompt: 9_999,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() =>
      expect(screen.getByText('Ranked by spend — no positive spend in this window')).toBeTruthy()
    );
    expect(screen.queryByText('Ranked by tokens — no spend in this window')).toBeNull();
    // Spend figures in spend order (least negative first), not token values.
    // (`-$1.00` also appears as the cost-per-request stat, hence getAllByText.)
    expect(screen.getAllByText('-$1.00').length).toBeGreaterThan(0);
    expect(screen.getAllByText('-$10.00').length).toBeGreaterThan(0);
  });

  it('surfaces both the credential error message and its remedy when disconnected', async () => {
    await renderScreen(<OverviewScreen />, { tier: null });
    await waitFor(() => expect(screen.getByText('No account connected')).toBeTruthy());

    await act(async () => {
      useCredentialStore.setState({
        status: 'disconnected',
        error: new ApiError({
          kind: 'unauthorized',
          message: 'OpenRouter did not accept this key.',
          remedy: 'Create a fresh key at openrouter.ai/settings/keys.',
        }),
      });
    });

    await waitFor(() =>
      expect(screen.getByText('OpenRouter did not accept this key.')).toBeTruthy()
    );
    expect(screen.getByText('Create a fresh key at openrouter.ai/settings/keys.')).toBeTruthy();
  });

  it('checking + error retries with verify() while the error is retained', async () => {
    await renderScreen(<OverviewScreen />, { tier: null });
    await waitFor(() => expect(screen.getByText('No account connected')).toBeTruthy(), {
      timeout: 5_000,
    });

    // Replace the probe with a spy: the real verify() outcome depends on
    // vault state earlier tests in this file leave behind, but the wiring
    // under test is simply "retry calls verify()".
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    try {
      await act(async () => {
        useCredentialStore.setState({
          status: 'checking',
          profile: null,
          // Pin the flag the harness seed does not reset: a leaked `true` from
          // an earlier test would disable the retry button under test.
          isRevalidating: false,
          verify: verifyMock as never,
          error: new ApiError({ kind: 'server', message: 'Could not reach OpenRouter.' }),
        });
      });

      await waitFor(() => expect(screen.getByText('Could not reach OpenRouter.')).toBeTruthy());
      await fireEvent.press(screen.getByText('Try again'));
      await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1));
      // The spy does not clear the store error, so the ErrorState (not a
      // skeleton) is still what the checking branch renders after the probe.
      expect(screen.getByText('Could not reach OpenRouter.')).toBeTruthy();
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('shows offline retries for paused chart and models reads while stats stay quiet', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText('$19.00 of $20.00 used')).toBeTruthy(), {
      timeout: 5_000,
    });
    await act(async () => {});

    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(screen.getAllByText('You are offline.').length).toBeGreaterThan(1)
      );
      // The stats section shares the chart's read: it stays quiet (no second
      // error, no endlessly pulsing skeleton) — and with no body to show,
      // the section itself is gated out entirely rather than stranding
      // its heading over nothing for the whole offline period.
      expect(screen.queryByText('This period')).toBeNull();
      expect(screen.queryByLabelText('Loading this period')).toBeNull();
      expect(screen.queryByLabelText('Loading spend over time')).toBeNull();
      expect(screen.queryByLabelText('Loading top models')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('keeps skeleton headings reachable under a single Loading overview label', async () => {
    routeAnalytics({});
    await renderScreen(<OverviewScreen />, { hydrated: false });

    await waitFor(() => expect(screen.getByLabelText('Loading overview')).toBeTruthy(), {
      timeout: 5_000,
    });
    for (const title of ['Left', 'Spend over time', 'This period', 'Key limits', 'Top models']) {
      expect(screen.getByLabelText(title)).toBeTruthy();
    }
  });

  it('speaks a flat trend as "Level." in the chart label, via the shared trendWord', async () => {
    // Per-bucket mean 10 in both halves (3 + 4 buckets): flat. Every bucket
    // is $10, so the per-bucket means of both halves are equal and the trend
    // is flat (`trendDirection` judges per-bucket means, not sums — a
    // 3-vs-4-half split with equal sums is still trending down).
    routeAnalytics({
      stats: (input) => {
        const start = new Date(input.timeRange!.start).getTime();
        return [10, 10, 10, 10, 10, 10, 10].map((total, i) => ({
          date__day: new Date(start + i * 86_400_000).toISOString(),
          total_usage: total,
          request_count: 10,
          tokens_prompt: 100,
          tokens_completion: 50,
        }));
      },
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.queryAllByLabelText(/Level\./).length).toBeGreaterThan(0));
    expect(screen.queryAllByLabelText(/Trending flat/).length).toBe(0);
  });
});

/**
 * Ranking honesty, the below-fold latch, retained windows, Retry-After
 * pulls, partial-offline heroes and remedy-row failure feedback.
 */
describe('ranking honesty, latch, retention and remedies', () => {
  // For the tests here that pin the date.
  afterEach(() => jest.useRealTimers());

  it('ranks by tokens without claiming $0 when the ranking spend column is absent', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => [
        {
          model: 'anthropic/claude-sonnet-4.5',
          // No total_usage column: spend was not reported for this ranking.
          request_count: 10,
          tokens_prompt: 3_000_000_000,
          tokens_completion: 0,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() =>
      expect(screen.getByText('Spend not reported — ranked by tokens')).toBeTruthy()
    );
    expect(screen.queryByText('Ranked by tokens — no spend in this window')).toBeNull();
    expect(screen.getAllByText('3B').length).toBeGreaterThan(0);
  });

  it('falls back to requests when spend and tokens are both unreported/all-zero', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 22,
          tokens_prompt: 0,
          tokens_completion: 0,
        },
      ],
      models: () => [
        {
          model: 'anthropic/claude-sonnet-4.5',
          total_usage: 0,
          request_count: 17,
        },
        {
          model: 'openai/gpt-x',
          total_usage: 0,
          request_count: 9,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() =>
      expect(screen.getByText('Ranked by requests — no spend in this window')).toBeTruthy()
    );
    expect(screen.getAllByText('17').length).toBeGreaterThan(0);
    expect(screen.queryByText(/0 tok/)).toBeNull();
    expect(screen.queryByText(/Ranked by tokens/)).toBeNull();
  });

  it('says reasoning was not reported — not "no output tokens" — when completion tokens exist', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 5,
          tokens_prompt: 100,
          tokens_completion: 100,
          // No reasoning_tokens column.
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Reasoning not reported')).toBeTruthy());
    expect(screen.queryByText('No output tokens')).toBeNull();
  });

  it('escalates the free-model meter tone at exhaustion and drops the cap reference on an uncapped key', async () => {
    givenApi({
      fetchCredits: { total_credits: 20, total_usage: 1 },
      fetchKeyInfo: {
        ...KEY_FIXTURE,
        limit: null,
        limit_remaining: null,
        is_free_tier: false,
        free_model_daily_requests: { limit: 50, remaining: 0, used: 50 },
      },
    });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(screen.getByText('0 of 50 left', { includeHiddenElements: true })).toBeTruthy()
    );
    expect(screen.getByText('Free models draw on a separate daily allowance.')).toBeTruthy();
    expect(screen.queryByText(/not on the spend cap above/)).toBeNull();
    // Free-model meter at 100% used: the exhausted meter must not render in
    // the healthy accent colour.
    const fills = screen.getAllByTestId('progress-fill');
    expect(fills).toHaveLength(1);
    const flat = (node: (typeof fills)[number]) =>
      StyleSheet.flatten(node.props.style as never) as Record<string, unknown>;
    const freeFill = flat(fills[0]!);
    expect(freeFill.backgroundColor).toBe(themes.light.colors.danger);
    expect(freeFill.backgroundColor).not.toBe('#C8FF00');
    expect(freeFill.transform).toEqual([{ scaleX: 1 }]);
  });

  it('holds the previous-window and top-models reads until the hero read settles', async () => {
    analyticsCalls.length = 0;
    (mockedOpenrouter.fetchProviderIcons as jest.Mock).mockClear();
    let releaseHero: (rows: Record<string, unknown>[]) => void = () => undefined;
    const heroRows = new Promise<Record<string, unknown>[]>((resolve) => {
      releaseHero = resolve;
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        analyticsCalls.push({
          metrics: [...input.metrics],
          dimensions: input.dimensions ? [...input.dimensions] : undefined,
          timeRange: input.timeRange,
          granularity: input.granularity,
          limit: input.limit,
          groupLimit: input.groupLimit,
          orderBy: input.orderBy ? { ...input.orderBy } : undefined,
        });
        if (input.dimensions?.includes('model')) return response([]);
        if (input.timeRange?.start !== currentWindowStart()) return response([]);
        return response((await heroRows).map((row) => projectRow(row, input)));
      }
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText('$19.00 of $20.00 used')).toBeTruthy());

    // The hero could paint, but neither below-fold read has fired yet.
    expect(analyticsCalls).toHaveLength(1);
    expect(analyticsCalls[0]?.dimensions).toBeUndefined();
    // The icons read waits for the same latch: no logo can render until the
    // ranking lands, so the full provider list must not join the hero burst.
    expect(mockedOpenrouter.fetchProviderIcons).not.toHaveBeenCalled();

    releaseHero([
      {
        date__day: currentWindowStart(),
        total_usage: 12.5,
        request_count: 7,
        tokens_prompt: 100,
        tokens_completion: 50,
      },
    ]);
    await waitFor(() =>
      expect(analyticsCalls.some((call) => call.dimensions?.includes('model'))).toBe(true)
    );
    expect(
      analyticsCalls.some(
        (call) => call.dimensions === undefined && call.timeRange?.start !== currentWindowStart()
      )
    ).toBe(true);
    // The latch released, so the icons read fires with the ranking it serves.
    await waitFor(() => expect(mockedOpenrouter.fetchProviderIcons).toHaveBeenCalled());
  });

  it('does not fetch provider icons for a regular key that can never render a logo', async () => {
    routeAnalytics({});
    (mockedOpenrouter.fetchProviderIcons as jest.Mock).mockClear();

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(screen.getByText('All-time spend on this key — not your account balance')).toBeTruthy()
    );
    expect(mockedOpenrouter.fetchProviderIcons).not.toHaveBeenCalled();
  });

  it('keeps the previous window on screen when the range switch fails', async () => {
    routeAnalytics({ stats: (input) => [fundedRow(input)] });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());

    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const start30d = toApiTimestamp(buildTimeRange('30d').start);
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        if (input.dimensions?.includes('model')) return response([]);
        if (input.timeRange?.start === start30d) {
          throw new ApiError({ kind: 'server', message: 'New window unavailable.' });
        }
        return response([fundedRow(input)].map((row) => projectRow(row, input)));
      }
    );
    try {
      await fireEvent.press(screen.getByText('30D'));
      await waitFor(() => {
        expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();
        expect(
          screen.getAllByText('Previous window', { includeHiddenElements: true }).length
        ).toBeGreaterThan(0);
      });
      // The retained window renders under its own label, not as the new
      // window's error — and the settle must not announce the new range.
      expect(screen.queryByText('New window unavailable.')).toBeNull();
      const announced = announceSpy.mock.calls.map(([message]) => String(message));
      expect(announced.some((message) => /^Now showing/.test(message))).toBe(false);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('does not refetch a Retry-After-waiting query on pull-to-refresh', async () => {
    routeAnalytics({});
    (mockedOpenrouter.fetchCredits as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'Too many requests.', retryAfterMs: 60_000 })
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText('Too many requests.')).toBeTruthy());
    await act(async () => {});
    (mockedOpenrouter.fetchCredits as jest.Mock).mockClear();

    const root = screen.getByTestId('overview-screen');
    const control = (
      root.props as {
        refreshControl?: { props: { onRefresh?: () => void } };
      }
    ).refreshControl;
    control?.props.onRefresh?.();
    await act(async () => {});

    expect(mockedOpenrouter.fetchCredits).not.toHaveBeenCalled();
  });

  it('does not re-probe the credential on pull while its Retry-After wait runs', async () => {
    await renderScreen(<OverviewScreen />, { tier: null });
    await waitFor(() => expect(screen.getByText('No account connected')).toBeTruthy(), {
      timeout: 5_000,
    });

    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    try {
      await act(async () => {
        useCredentialStore.setState({
          status: 'checking',
          profile: null,
          isRevalidating: false,
          verify: verifyMock as never,
          error: new ApiError({
            kind: 'server',
            message: 'Could not reach OpenRouter.',
            retryAfterMs: 60_000,
          }),
        });
      });
      await waitFor(() => expect(screen.getByText('Could not reach OpenRouter.')).toBeTruthy());

      const root = screen.getByTestId('overview-checking');
      const control = (
        root.props as {
          refreshControl?: { props: { onRefresh?: () => void } };
        }
      ).refreshControl;
      control?.props.onRefresh?.();
      await act(async () => {});

      expect(verifyMock).not.toHaveBeenCalled();
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('shows an offline retry for a paused balance read instead of pulsing forever', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
    });
    (mockedOpenrouter.fetchCredits as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy(), {
      timeout: 5_000,
    });

    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(screen.getAllByText('You are offline.').length).toBeGreaterThan(0)
      );
      expect(screen.queryByLabelText('Loading balance')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('shows an offline retry for Key limits while /key is paused', async () => {
    (mockedOpenrouter.fetchKeyInfo as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );

    await renderScreen(<OverviewScreen />, { tier: 'regular' });
    await waitFor(() => expect(screen.getByLabelText('Loading key limits')).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(screen.getAllByText('You are offline.').length).toBeGreaterThan(0)
      );
      expect(screen.queryByLabelText('Loading key limits')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('stacks no duplicate connect screen on a rapid double-tap', async () => {
    await renderScreen(<OverviewScreen />, { tier: null });
    const action = await waitFor(() => screen.getByText('Connect a key'));
    (routerMock.push as jest.Mock).mockClear();

    await fireEvent.press(action);
    await fireEvent.press(action);

    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });

  it('names the address when no browser handles the Add-credits remedy', async () => {
    givenApi({ fetchCredits: { total_credits: 20, total_usage: 20.48 } });
    routeAnalytics({});
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false);
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText('$20.48 of $20.00 used')).toBeTruthy());
      await fireEvent.press(screen.getByText('Add credits at openrouter.ai/settings/credits'));
      await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());
      expect(screen.getByText(/Go to openrouter\.ai\/settings\/credits yourself\./)).toBeTruthy();
    } finally {
      openURL.mockRestore();
    }
  });

  it('shows the peak and trend in the visible chart caption, not only in its a11y label', async () => {
    routeAnalytics({
      stats: (input) => {
        const start = new Date(input.timeRange!.start).getTime();
        return [10, 20, 10, 5, 5, 5, 5].map((total, i) => ({
          date__day: new Date(start + i * 86_400_000).toISOString(),
          total_usage: total,
          request_count: 10,
          tokens_prompt: 100,
          tokens_completion: 50,
        }));
      },
    });

    await renderScreen(<OverviewScreen />);

    const caption = await waitFor(() => screen.getByText(/\$60\.00 total/));
    const captionText = String(caption.props.children);
    expect(captionText).toContain('peak $20.00 on');
    expect(captionText).toContain('Trending down');
  });

  it('omits the peak date when the displayed peak is tied across buckets', async () => {
    routeAnalytics({
      stats: (input) => {
        const start = new Date(input.timeRange!.start).getTime();
        return [20, 20, 5, 5, 5, 5, 5].map((total, i) => ({
          date__day: new Date(start + i * 86_400_000).toISOString(),
          total_usage: total,
          request_count: 10,
          tokens_prompt: 100,
          tokens_completion: 50,
        }));
      },
    });

    await renderScreen(<OverviewScreen />);

    const caption = await waitFor(() => screen.getByText(/\$65\.00 total/));
    const captionText = String(caption.props.children);
    // Two buckets print the $20.00 peak, so neither day is "the" peak day:
    // the figure stays, the on-date clause goes — in both sentences.
    expect(captionText).toContain('peak $20.00');
    expect(captionText).not.toContain('peak $20.00 on');
    expect(screen.queryAllByLabelText(/Peak \$20\.00\./).length).toBeGreaterThan(0);
    expect(screen.queryAllByLabelText(/Peak \$20\.00 on/).length).toBe(0);
  });

  it('dates the peak caption with the UTC bucket readout for the peak day', async () => {
    routeAnalytics({
      stats: (input) => {
        const start = new Date(input.timeRange!.start).getTime();
        return [10, 20, 10, 5, 5, 5, 5].map((total, i) => ({
          date__day: new Date(start + i * 86_400_000).toISOString(),
          total_usage: total,
          request_count: 10,
          tokens_prompt: 100,
          tokens_completion: 50,
        }));
      },
    });

    await renderScreen(<OverviewScreen />);

    const caption = await waitFor(() => screen.getByText(/\$60\.00 total/));
    const captionText = String(caption.props.children);
    // Day buckets are UTC calendar days, so the readout is the UTC label
    // (with the year outside the current UTC year — pinned in the lib's
    // `formatBucketReadout` tests); the old local-calendar axis label read
    // the previous day under Pacific/Midway.
    const peakDate = new Date(buildTimeRange('7d').start.getTime() + 86_400_000);
    expect(captionText).toContain(`peak $20.00 on ${formatBucketReadout(peakDate, 'day')}`);
  });

  it('dashes Requests when unreported and Tokens when the pair is half-reported', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 12.5,
          tokens_prompt: 100,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText('Requests')).toBeTruthy());

    // The Stat root's host Texts in order: [label, value, delta/reserve,
    // detail/reserve]. The value is the second child of the ancestor whose
    // first child is the label itself.
    const statValue = (label: string): unknown => {
      let node = screen.getByText(label).parent;
      for (let depth = 0; depth < 4 && node; depth += 1) {
        const kids = node.children ?? [];
        const [first, second] = kids;
        if (
          first &&
          second &&
          typeof first !== 'string' &&
          first.props?.children === label &&
          typeof second !== 'string'
        ) {
          return second.props?.children;
        }
        node = node.parent;
      }
      return undefined;
    };
    // No request_count column anywhere: a folded 0 would invent activity.
    expect(statValue('Requests')).toBe('—');
    // Prompt tokens without completion tokens: half a sum is not a total.
    expect(statValue('Tokens')).toBe('—');
    // Reported spend still prints beside the dashes.
    expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();
  });

  it('hides the Key limits lifetime figure when usage is null (unreported)', async () => {
    givenApi({ fetchKeyInfo: { ...KEY_FIXTURE, usage: null } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    const label = await waitFor(() => screen.getByText(KEY_FIXTURE.label));
    // The spread row carries only the key label: an unreported lifetime
    // figure renders nothing beside it, never a dashed placeholder.
    expect(label.parent?.children).toHaveLength(1);
  });

  it('headlines a net-credit trimmed period as a credit, not as spend', async () => {
    pinDateMidWeek();
    useAnalyticsRangeStore.setState({ overviewRange: '90d' });
    const currentStart = toApiTimestamp(buildTimeRange('90d', nowBucketStart('90d')).start);
    const trailingDayIso = new Date(
      buildTimeRange('90d', nowBucketStart('90d')).end.getTime() - 86_400_000
    ).toISOString();
    routeAnalytics({
      stats: (input) =>
        input.timeRange?.start === currentStart
          ? [
              {
                date__day: trailingDayIso,
                total_usage: -5,
                request_count: 3,
                tokens_prompt: 100,
                tokens_completion: 0,
              },
            ]
          : [],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(
      () => expect(screen.getByText('Current week to date shows a credit')).toBeTruthy(),
      { timeout: 5_000 }
    );
    expect(screen.getByText(/-\$5\.00 in the current partial week/)).toBeTruthy();
    expect(screen.queryByText('Current week to date shows spend')).toBeNull();
  });
});

/**
 * Production-pass residuals: the latch's 3s fallback and tab-return re-arm
 * scaffolding, the free/token honesty gates, silent-failure surfaces, the
 * cached-switch announcement, pre-load headings and the external-open guard.
 */
describe('retention, latch and token-reporting edge cases', () => {
  it('releases the below-fold reads after the bounded 3s fallback when the hero never settles', async () => {
    jest.useFakeTimers();
    try {
      analyticsCalls.length = 0;
      (mockedOpenrouter.fetchProviderIcons as jest.Mock).mockClear();
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (input: AnalyticsInput) => {
          analyticsCalls.push({
            metrics: [...input.metrics],
            dimensions: input.dimensions ? [...input.dimensions] : undefined,
            timeRange: input.timeRange,
            granularity: input.granularity,
            limit: input.limit,
            groupLimit: input.groupLimit,
            orderBy: input.orderBy ? { ...input.orderBy } : undefined,
          });
          if (input.dimensions?.includes('model')) return response([]);
          if (input.timeRange?.start !== currentWindowStart()) return response([]);
          // The hero hangs forever: only the fallback can release the latch.
          return response(await new Promise<Record<string, unknown>[]>(() => undefined));
        }
      );

      await renderScreen(<OverviewScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(analyticsCalls).toHaveLength(1);
      expect(mockedOpenrouter.fetchProviderIcons).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(2_900);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(analyticsCalls.some((call) => call.dimensions?.includes('model'))).toBe(false);

      await act(async () => {
        jest.advanceTimersByTime(200);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(analyticsCalls.some((call) => call.dimensions?.includes('model'))).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('re-arms the Connect single-entry latch after a blur→focus return', async () => {
    await renderScreen(<OverviewScreen />, { tier: null });
    const action = await waitFor(() => screen.getByText('Connect a key'));
    (routerMock.push as jest.Mock).mockClear();

    await fireEvent.press(action);
    await fireEvent.press(action);
    expect(routerMock.push).toHaveBeenCalledTimes(1);

    // Leave and come back (the user backed out of /connect): the focus edge
    // must clear the latch, or Connect is dead for the whole session.
    // The subscribing focus stub re-renders the screen on each flip, so
    // the flips alone observe the edge — no paired store poke needed.
    await act(async () => {
      setIsFocused(false);
    });
    await act(async () => {
      setIsFocused(true);
    });

    const freshAction = await waitFor(() => screen.getByText('Connect a key'));
    await fireEvent.press(freshAction);
    expect(routerMock.push).toHaveBeenCalledTimes(2);
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });

  it('dashes the free-spend hero tokens when the token pair is half-reported', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 100,
          tokens_prompt: 5_000_000,
          // No tokens_completion column: the prompt-only sum is not a total.
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('All requests free in this window')).toBeTruthy());
    expect(screen.getByLabelText('Tokens not reported')).toBeTruthy();
    expect(screen.queryByText('5M')).toBeNull();
  });

  it('shows a server-reported token total on the Tokens tile when the halves are incomplete', async () => {
    // Through the real wire projection (`routeAnalytics`/`projectRow`): the
    // row only reaches the summary if production actually requested
    // `tokens_total`, which the captured-calls assertions below pin for
    // both the stat and the model queries.
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 5,
          tokens_prompt: 100,
          // No tokens_completion, but the server reported its own total: the
          // summary's `totalTokens` exists, so the tile must not dash.
          tokens_total: 5000,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText(/\$5\.00 total/)).toBeTruthy());
    expect(screen.getByText('5K')).toBeTruthy();
    expect(screen.queryByText('Tokens not reported')).toBeNull();
    const statCall = analyticsCalls.find(
      (call) => !call.dimensions && call.timeRange?.start === currentWindowStart()
    );
    expect(statCall?.metrics).toContain('tokens_total');
    await waitFor(() =>
      expect(
        analyticsCalls.some(
          (call) => call.dimensions?.includes('model') && call.metrics.includes('tokens_total')
        )
      ).toBeTruthy()
    );
  });

  it('shows a server-reported token total in the free-spend hero when the halves are incomplete', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 0,
          request_count: 100,
          tokens_prompt: 100,
          tokens_total: 5000,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('All requests free in this window')).toBeTruthy());
    expect(screen.getByLabelText('5,000 tokens')).toBeTruthy();
    expect(screen.queryByLabelText('Tokens not reported')).toBeNull();
    const statCall = analyticsCalls.find(
      (call) => !call.dimensions && call.timeRange?.start === currentWindowStart()
    );
    expect(statCall?.metrics).toContain('tokens_total');
    await waitFor(() =>
      expect(
        analyticsCalls.some(
          (call) => call.dimensions?.includes('model') && call.metrics.includes('tokens_total')
        )
      ).toBeTruthy()
    );
  });

  it('does not call a net-zero refund window free', async () => {
    const dayMs = 86_400_000;
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 50,
          tokens_prompt: 100,
          tokens_completion: 50,
        },
        {
          date__day: new Date(new Date(input.timeRange!.start).getTime() + dayMs).toISOString(),
          total_usage: -5,
          request_count: 50,
          tokens_prompt: 100,
          tokens_completion: 50,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    // Charges and refunds cancel to $0.00, but that is not a measured free
    // request: the chart plots the real (netting) window and nothing claims
    // "free" anywhere on screen.
    await waitFor(() => expect(screen.getByText(/\$0\.00 total/)).toBeTruthy());
    expect(screen.queryByText('All requests free in this window')).toBeNull();
    expect(screen.queryAllByText('All requests free')).toHaveLength(0);
  });

  it('says output tokens were not reported — not "no output tokens" — for prompt-only rows', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 5,
          tokens_prompt: 100,
          // No tokens_completion column at all.
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Output tokens not reported')).toBeTruthy());
    expect(screen.queryByText('No output tokens')).toBeNull();
  });

  it('states a failed range switch inline with a retry instead of failing silently', async () => {
    routeAnalytics({ stats: (input) => [fundedRow(input)] });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());

    const start30d = toApiTimestamp(buildTimeRange('30d').start);
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        if (input.dimensions?.includes('model')) return response([]);
        if (input.timeRange?.start === start30d) {
          throw new ApiError({ kind: 'server', message: 'New window unavailable.' });
        }
        return response([fundedRow(input)].map((row) => projectRow(row, input)));
      }
    );
    await fireEvent.press(screen.getByText('30D'));

    await waitFor(
      () =>
        expect(
          screen.getByText(
            new RegExp(`Couldn't load ${buildTimeRange('30d').label} — showing the previous window`)
          )
        ).toBeTruthy(),
      { timeout: 5_000 }
    );
    expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();
    // `alert={false}` on this notice: the FreshnessNote's refresh-failed
    // flip announces the same failure politely in the same commit, so the
    // notice stays an accessible stop without also mounting as an
    // assertive live region (the previous-period notice, with no flip
    // behind it, keeps the default alert).
    expect(screen.queryByRole('alert')).toBeNull();

    const retry = screen.getByLabelText('Retry loading the requested window');
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockClear();
    await fireEvent.press(retry);
    await waitFor(() => expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalled());
  });

  it('keeps the retained Top models rows on screen when the ranking switch fails', async () => {
    // The ranking freezes with the hero: a failed switch must render the
    // retained rows under "Previous window", not discard them for the
    // section's ErrorState while the hero keeps its previous window.
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => [
        {
          model: 'anthropic/claude-sonnet-4.5',
          total_usage: 3,
          request_count: 10,
          tokens_prompt: 1000,
          tokens_completion: 500,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());

    const start30d = toApiTimestamp(buildTimeRange('30d').start);
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        if (input.dimensions?.includes('model')) {
          throw new ApiError({ kind: 'server', message: 'Ranking unavailable.' });
        }
        if (input.timeRange?.start === start30d) {
          throw new ApiError({ kind: 'server', message: 'New window unavailable.' });
        }
        return response([fundedRow(input)].map((row) => projectRow(row, input)));
      }
    );
    await fireEvent.press(screen.getByText('30D'));

    await waitFor(
      () => {
        // The retained ranking row is still on screen…
        expect(screen.getByText(/claude-sonnet/)).toBeTruthy();
        // …the ranking's own failure never replaces it with an ErrorState…
        expect(screen.queryByText('Ranking unavailable.')).toBeNull();
        // …and the headed sections say which window is showing: chart,
        // stats and Top models all carry the retained window's scope.
        expect(
          screen.getAllByText('Previous window', { includeHiddenElements: true }).length
        ).toBeGreaterThanOrEqual(3);
      },
      { timeout: 5_000 }
    );
  });

  it('refetches every analytics query from the Top models retry', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => {
        throw new ApiError({ kind: 'server', message: 'Ranking unavailable.' });
      },
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Ranking unavailable.')).toBeTruthy());

    const currentStatsCalls = () =>
      analyticsCalls.filter(
        (call) => !call.dimensions && call.timeRange?.start === currentWindowStart()
      ).length;
    const previousCalls = () =>
      analyticsCalls.filter(
        (call) => !call.dimensions && call.timeRange?.start !== currentWindowStart()
      ).length;
    const currentBefore = currentStatsCalls();
    const previousBefore = previousCalls();

    await fireEvent.press(screen.getByText('Try again'));

    // The ranking shares its window with the hero read and the previous-
    // period comparison: pressing its retry re-reads all three, so the
    // sections cannot disagree about freshness after the press.
    await waitFor(() => expect(currentStatsCalls()).toBeGreaterThan(currentBefore));
    await waitFor(() => expect(previousCalls()).toBeGreaterThan(previousBefore));
  });

  it('marks a failed previous-period read instead of silently dropping the deltas', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      previous: () => {
        throw new ApiError({ kind: 'server', message: 'Previous unavailable.' });
      },
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/Couldn't load the previous period/)).toBeTruthy());
    expect(screen.getByLabelText('Retry loading the previous period')).toBeTruthy();
  });

  it('announces a range switch served straight from fresh cache', async () => {
    routeAnalytics({ stats: (input) => [fundedRow(input)] });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());

    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await fireEvent.press(screen.getByText('30D'));
      await waitFor(
        () =>
          expect(
            announceSpy.mock.calls.some(
              ([message]) =>
                String(message) === `Now showing the ${buildTimeRange('30d').label} trend`
            )
          ).toBe(true),
        { timeout: 5_000 }
      );
      announceSpy.mockClear();

      // Back to 7D within gcTime: no placeholder flip ever happens, but the
      // displayed window changed — the settle announce must still fire.
      await fireEvent.press(screen.getByText('7D'));
      await waitFor(
        () =>
          expect(
            announceSpy.mock.calls.some(
              ([message]) =>
                String(message) === `Now showing the ${buildTimeRange('7d').label} trend`
            )
          ).toBe(true),
        { timeout: 5_000 }
      );
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('carries the Overview heading while the credential is still checking', async () => {
    await renderScreen(<OverviewScreen />, { hydrated: false });

    await waitFor(() => expect(screen.getByText('Overview')).toBeTruthy());
    expect(screen.getByText('Spend over time')).toBeTruthy();
  });

  it('fires one browser open for a double-tapped remedy row', async () => {
    givenApi({ fetchCredits: { total_credits: 20, total_usage: 20.48 } });
    routeAnalytics({});
    const openURL = jest
      .spyOn(Linking, 'openURL')
      .mockImplementation(() => new Promise<boolean>(() => undefined));
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText('$20.48 of $20.00 used')).toBeTruthy());

      const row = screen.getByText('Add credits at openrouter.ai/settings/credits');
      await fireEvent.press(row);
      await fireEvent.press(row);

      expect(openURL).toHaveBeenCalledTimes(1);
    } finally {
      openURL.mockRestore();
    }
  });

  it('renders the Top-models empty state as a compact panel like its siblings', async () => {
    routeAnalytics({ stats: (input) => [fundedRow(input)], models: () => [] });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('No models recorded in this window')).toBeTruthy());
    expect(
      screen.getByText('No spend or requests were recorded for any model in this window.')
    ).toBeTruthy();
  });
});

/**
 * Round-8 fixes: honest dashes/deltas, remedy press language, Dynamic Type
 * caps, unsafe model ids, frozen-window retention scopes, the models'
 * own failed switch, the clipboard retry, the bucketed 90d label and the
 * tab-return latch re-arm.
 */
describe('unreported figures, announcements and retained windows', () => {
  it('dashes an unreported Requests count with an explanation and invents no −100% delta', async () => {
    routeAnalytics({
      // Spend and tokens reported, request_count absent in the current
      // window only — the tile dashes, and the delta must not compute
      // boundedDelta(0, previous) into "↓ 100%".
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 12.5,
          tokens_prompt: 2_000_000,
          tokens_completion: 1_000_000,
        },
      ],
      previous: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 5_000,
          tokens_prompt: 100,
          tokens_completion: 50,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Requests not reported')).toBeTruthy());
    expect(screen.queryByText(/100%/)).toBeNull();
  });

  it('dashes an unreported Tokens pair with an explanation', async () => {
    routeAnalytics({
      stats: (input) => [
        {
          date__day: input.timeRange!.start,
          total_usage: 5,
          request_count: 5,
          tokens_prompt: 100,
          // No tokens_completion column: the pair is incomplete.
        },
      ],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Tokens not reported')).toBeTruthy());
  });

  it('suffixes the free-model allowance when remaining is unreported, keeping the spread exposed', async () => {
    givenApi({
      fetchKeyInfo: {
        ...KEY_FIXTURE,
        // The mock bypasses the client schema, so this stages the wire
        // shape the branch defends: limit known, remaining unreported.
        free_model_daily_requests: { limit: 50, remaining: null, used: 38 },
      },
    });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() => expect(screen.getByText('50 allowance')).toBeTruthy());
    // No meter renders (the used fraction is unknown), so the spread is
    // the only AT stop carrying the figure and must stay exposed.
    const label = screen.getByText('Free-model requests today');
    expect(label.parent?.props.accessibilityElementsHidden).toBeFalsy();
  });

  it('folds the free-model count into the meter label and hides the spread from AT when the meter renders', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(screen.getByLabelText(/Free-model requests today, 12 of 50 left/)).toBeTruthy()
    );
    const label = screen.getByText('Free-model requests today', { includeHiddenElements: true });
    expect(label.parent?.props.accessibilityElementsHidden).toBe(true);
  });

  it('fires haptics and presses to the sunken fill on a remedy row', async () => {
    givenApi({ fetchCredits: { total_credits: 20, total_usage: 20.48 } });
    routeAnalytics({});
    (Haptics.selectionAsync as jest.Mock).mockClear();

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText('$20.48 of $20.00 used')).toBeTruthy());

    const row = screen.getByLabelText('Add credits at openrouter.ai/settings/credits');
    const touchEvent = {
      persist: () => {},
      stopPropagation: () => {},
      preventDefault: () => {},
      nativeEvent: {
        timestamp: 1,
        locationX: 10,
        locationY: 10,
        pageX: 10,
        pageY: 10,
        target: 1,
        touches: [],
        changedTouches: [],
      },
    };
    await fireEvent(row, 'responderGrant', touchEvent);
    const pressedStyle = StyleSheet.flatten(row.props.style as never) as Record<string, unknown>;
    expect([
      themes.light.colors.surfacePressedSunken,
      themes.dark.colors.surfacePressedSunken,
    ]).toContain(pressedStyle.backgroundColor);

    await fireEvent.press(screen.getByText('Add credits at openrouter.ai/settings/credits'));
    expect(Haptics.selectionAsync).toHaveBeenCalled();
  });

  it('does not navigate from a ranked row whose model id is unsafe (lone surrogate)', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => [
        {
          model: 'a/\ud800b',
          total_usage: 30,
          request_count: 9,
          tokens_prompt: 900,
          tokens_completion: 100,
        },
        {
          model: 'anthropic/claude-sonnet-4.5',
          total_usage: 3,
          request_count: 10,
          tokens_prompt: 1000,
          tokens_completion: 500,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());
    (routerMock.push as jest.Mock).mockClear();

    // Expo Router's href encoding throws URIError synchronously on a lone
    // surrogate; the row must simply not be pressable.
    const unsafeRow = screen.getByText(/a\/.*b/);
    await fireEvent.press(unsafeRow);
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('does not print "0 tok" for a folded Other half-reported on tokens', async () => {
    const models = [
      ...Array.from({ length: 6 }, (_, i) => ({
        model: `vendor/model-${i}`,
        total_usage: 30 - i,
        request_count: 10,
        tokens_prompt: 1000,
        tokens_completion: 500,
      })),
      // The folded tail reported prompt tokens only: its token sum folds
      // to 0 with hasTokens false, which must not read as measured zero.
      {
        model: 'vendor/tail-a',
        total_usage: 1,
        request_count: 5,
        tokens_prompt: 4000,
      },
      {
        model: 'vendor/tail-b',
        total_usage: 1,
        request_count: 5,
        tokens_prompt: 3000,
      },
    ];
    routeAnalytics({ stats: (input) => [fundedRow(input)], models: () => models });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText(/more/)).toBeTruthy());
    expect(screen.queryByText('0 tok')).toBeNull();
  });

  it('keeps new-window Top models in a skeleton while the hero is placeholder-pending, then names the requested window after a failed switch', async () => {
    const start30d = toApiTimestamp(buildTimeRange('30d').start);
    let rejectHero30: (error: unknown) => void = () => undefined;
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        analyticsCalls.push({
          metrics: [...input.metrics],
          dimensions: input.dimensions ? [...input.dimensions] : undefined,
          timeRange: input.timeRange,
          granularity: input.granularity,
          limit: input.limit,
          groupLimit: input.groupLimit,
          orderBy: input.orderBy ? { ...input.orderBy } : undefined,
        });
        if (input.dimensions?.includes('model')) {
          if (input.timeRange?.start === start30d) {
            return response(
              [
                {
                  model: 'anthropic/claude-sonnet-4.5',
                  total_usage: 30,
                  request_count: 9,
                  tokens_prompt: 900,
                  tokens_completion: 100,
                },
              ].map((row) => projectRow(row, input))
            );
          }
          // The 7d ranking never settles before the switch, so no frozen
          // pair exists when the 30d ranking lands.
          return response(await new Promise<Record<string, unknown>[]>(() => undefined));
        }
        if (input.timeRange?.start === start30d) {
          return response(
            await new Promise<Record<string, unknown>[]>((_resolve, reject) => {
              rejectHero30 = reject;
            })
          );
        }
        return response([fundedRow(input)].map((row) => projectRow(row, input)));
      }
    );

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());

    await fireEvent.press(screen.getByText('30D'));

    // Hero placeholder-pending on 7d, ranking settled on 30d: held.
    await waitFor(() => expect(screen.getByLabelText('Loading top models')).toBeTruthy());
    expect(screen.queryByText(/claude-sonnet/)).toBeNull();
    expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();

    // The hero switch fails: the new ranking rows are valid data, shown
    // with the requested window named instead of a Previous-window scope.
    await act(async () => {
      rejectHero30(new ApiError({ kind: 'server', message: 'New window unavailable.' }));
    });
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());
    // The scope token is AT-hidden (folded into the header's label), so
    // the lookup includes hidden elements.
    expect(
      screen.getByText(buildTimeRange('30d').label, { includeHiddenElements: true })
    ).toBeTruthy();
  });

  it('surfaces a Top-models own failed switch with a retry while the hero succeeds', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => [
        {
          model: 'anthropic/claude-sonnet-4.5',
          total_usage: 3,
          request_count: 10,
          tokens_prompt: 1000,
          tokens_completion: 500,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());

    const start30d = toApiTimestamp(buildTimeRange('30d').start);
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        if (input.dimensions?.includes('model')) {
          throw new ApiError({ kind: 'server', message: 'Ranking unavailable.' });
        }
        if (input.timeRange?.start === start30d) {
          return response([fundedRow(input)].map((row) => projectRow(row, input)));
        }
        return response([fundedRow(input)].map((row) => projectRow(row, input)));
      }
    );
    await fireEvent.press(screen.getByText('30D'));

    await waitFor(() =>
      expect(
        screen.getByLabelText('Retry loading the top models for the requested window')
      ).toBeTruthy()
    );
    // Retained rows stay on screen under their Previous-window scope.
    expect(screen.getByText(/claude-sonnet/)).toBeTruthy();
    expect(
      screen.getAllByText('Previous window', { includeHiddenElements: true }).length
    ).toBeGreaterThanOrEqual(1);

    (mockedOpenrouter.queryAnalytics as jest.Mock).mockClear();
    await fireEvent.press(
      screen.getByLabelText('Retry loading the top models for the requested window')
    );
    await waitFor(() => expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalled());
  });

  it('does not wipe a retained frozen window when every new-window read and both credential reads fail', async () => {
    (mockedOpenrouter.fetchCredits as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'Credits unavailable.' })
    );
    (mockedOpenrouter.fetchKeyInfo as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'Key unavailable.' })
    );
    routeAnalytics({ stats: (input) => [fundedRow(input)] });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());

    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(async () => {
      throw new ApiError({ kind: 'server', message: 'New window unavailable.' });
    });
    await fireEvent.press(screen.getByText('30D'));

    await waitFor(() =>
      expect(
        screen.getByText(new RegExp(`Couldn't load ${buildTimeRange('30d').label}`))
      ).toBeTruthy()
    );
    expect(screen.getByText(/\$12\.50 total/)).toBeTruthy();
  });

  it('offers the clipboard-clear retry on the disconnected Overview', async () => {
    const retryMock = jest.fn(async () => true);
    useCredentialStore.setState({ retryClipboardClear: retryMock });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({
        error: new ApiError({
          kind: 'unknown',
          message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
          remedy: 'Copy something else to replace the stored key on the clipboard.',
        }),
      });
    });

    const retry = await waitFor(() => screen.getByText('Try clearing the clipboard again'));
    await fireEvent.press(retry);
    expect(retryMock).toHaveBeenCalledTimes(1);
  });

  it('names one bucketed 90d span on the remedy, the settle announce and the freshness suffix after midday UTC', async () => {
    jest.useFakeTimers();
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      jest.setSystemTime(new Date('2026-01-08T13:30:00.000Z'));
      const bucketed = buildTimeRange('90d', nowBucketStart('90d')).label;
      // Precondition: the spans genuinely diverge at this hour, so this
      // test would have caught the wall-clock derivation.
      expect(buildTimeRange('90d').label).not.toBe(bucketed);
      routeAnalytics({
        stats: (input) => [
          {
            date__day: input.timeRange!.start,
            total_usage: 0,
            request_count: 0,
            tokens_prompt: 0,
            tokens_completion: 0,
          },
        ],
      });

      await renderScreen(<OverviewScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      const remedy = screen.getByText(showNinetyDaysLabel());
      announceSpy.mockClear();

      await fireEvent.press(remedy);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });

      const announced = announceSpy.mock.calls.map(([message]) => String(message));
      expect(announced).toContain(showingNinetyDays());
      expect(announced).toContain(`Now showing the ${bucketed} trend`);
      expect(screen.getByText(new RegExp(`· ${bucketed}`))).toBeTruthy();
    } finally {
      announceSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('caps the key name at two lines and labels the lifetime figure', async () => {
    const dimsSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 2 }) as never);
    try {
      routeAnalytics({});

      await renderScreen(<OverviewScreen />, { tier: 'regular' });

      await waitFor(() => expect(screen.getByText(KEY_FIXTURE.label)).toBeTruthy());
      expect(screen.getByText(KEY_FIXTURE.label).props.numberOfLines).toBe(2);
      expect(screen.getByLabelText('Lifetime spend $4.50')).toBeTruthy();
    } finally {
      dimsSpy.mockRestore();
    }
  });

  it('leaves the Add-credits remedy label uncapped at large text', async () => {
    const dimsSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 2 }) as never);
    try {
      givenApi({ fetchCredits: { total_credits: 20, total_usage: 20.48 } });
      routeAnalytics({});

      await renderScreen(<OverviewScreen />);

      const remedyLabel = await waitFor(() =>
        screen.getByText('Add credits at openrouter.ai/settings/credits')
      );
      expect(remedyLabel.props.numberOfLines).toBeUndefined();
    } finally {
      dimsSpy.mockRestore();
    }
  });

  it('re-arms the secondary latch on a stale tab return, then releases after the hero settles', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-01-08T10:00:00.000Z'));
      const start30 = new Date('2026-01-08T10:00:00.000Z').getTime();
      void start30;
      let heroCalls = 0;
      let releaseHero: () => void = () => undefined;
      analyticsCalls.length = 0;
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (input: AnalyticsInput) => {
          analyticsCalls.push({
            metrics: [...input.metrics],
            dimensions: input.dimensions ? [...input.dimensions] : undefined,
            timeRange: input.timeRange,
            granularity: input.granularity,
            limit: input.limit,
            groupLimit: input.groupLimit,
            orderBy: input.orderBy ? { ...input.orderBy } : undefined,
          });
          if (input.dimensions?.includes('model')) return response([]);
          if (input.timeRange?.start !== currentWindowStart()) {
            return response([fundedRow(input)].map((row) => projectRow(row, input)));
          }
          heroCalls += 1;
          if (heroCalls === 1) {
            return response([fundedRow(input)].map((row) => projectRow(row, input)));
          }
          // Every later hero read hangs until released: the tab-return
          // refetch must not drag the secondaries along in its commit.
          return response(
            await new Promise<Record<string, unknown>[]>((resolve) => {
              releaseHero = () => resolve([fundedRow(input)].map((row) => projectRow(row, input)));
            })
          );
        }
      );
      const secondaryCalls = () =>
        analyticsCalls.filter(
          (call) =>
            call.dimensions?.includes('model') || call.timeRange?.start !== currentWindowStart()
        ).length;

      await renderScreen(<OverviewScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(secondaryCalls()).toBeGreaterThan(0);

      // Hero data goes stale (past the 30s live interval), then blur→focus.
      // The subscribing focus stub re-renders the screen on each flip,
      // so the flips alone observe the edge.
      jest.setSystemTime(new Date('2026-01-08T10:00:31.000Z'));
      const before = secondaryCalls();
      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        setIsFocused(true);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });

      // No secondary fired in the return commit while the hero hangs.
      expect(secondaryCalls()).toBe(before);

      await act(async () => {
        releaseHero();
        await jest.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(secondaryCalls()).toBeGreaterThan(before);
    } finally {
      jest.useRealTimers();
    }
  });
});

/**
 * AppState latch edge, retained Top-models under offline, external-remedy
 * and clipboard announcements, net-zero copy, uncapped warning.
 */
describe('announcements, offline retention and latch re-arming', () => {
  it('keeps the credit-billing runaway warning for a non-free-tier uncapped key', async () => {
    givenApi({
      fetchKeyInfo: { ...KEY_FIXTURE, is_free_tier: false, limit: null, limit_remaining: null },
    });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(screen.getByText('A runaway loop bills the account until you notice.')).toBeTruthy()
    );
  });

  it('announces a failed external remedy on native, not only in the visible Notice', async () => {
    givenApi({ fetchCredits: { total_credits: 20, total_usage: 20.48 } });
    routeAnalytics({});
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false as never);
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText('$20.48 of $20.00 used')).toBeTruthy());
      announceSpy.mockClear();

      await fireEvent.press(screen.getByText('Add credits at openrouter.ai/settings/credits'));

      await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());
      expect(
        announceSpy.mock.calls.some(
          ([message]) =>
            String(message) ===
            "Couldn't open that page. Go to openrouter.ai/settings/credits yourself."
        )
      ).toBe(true);
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('announces the clipboard-clear verdict when the retry unmounts its own button', async () => {
    const retryMock = jest.fn(async () => {
      // The real store clears its error on success, which unmounts the
      // focused button — the production path the earlier pin mocked away.
      useCredentialStore.setState({ error: null });
      return true;
    });
    useCredentialStore.setState({ retryClipboardClear: retryMock });
    routeAnalytics({});
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await renderScreen(<OverviewScreen />, { tier: null });
      await act(async () => {
        useCredentialStore.setState({
          error: new ApiError({
            kind: 'unknown',
            message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
            remedy: 'Copy something else to replace the stored key on the clipboard.',
          }),
        });
      });
      const retry = await waitFor(() => screen.getByText('Try clearing the clipboard again'));
      announceSpy.mockClear();

      await fireEvent.press(retry);

      await waitFor(() =>
        expect(screen.queryByText('Try clearing the clipboard again')).toBeNull()
      );
      expect(
        announceSpy.mock.calls.some(([message]) => String(message) === CLIPBOARD_CLEARED_MESSAGE)
      ).toBe(true);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('announces the clipboard-clear failure verdict too', async () => {
    const retryMock = jest.fn(async () => false);
    useCredentialStore.setState({ retryClipboardClear: retryMock });
    routeAnalytics({});
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await renderScreen(<OverviewScreen />, { tier: null });
      await act(async () => {
        useCredentialStore.setState({
          error: new ApiError({
            kind: 'unknown',
            message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
            remedy: 'Copy something else to replace the stored key on the clipboard.',
          }),
        });
      });
      const retry = await waitFor(() => screen.getByText('Try clearing the clipboard again'));
      announceSpy.mockClear();

      await fireEvent.press(retry);

      await waitFor(() =>
        expect(
          announceSpy.mock.calls.some(
            ([message]) => String(message) === CLIPBOARD_CLEAR_ERROR_MESSAGE
          )
        ).toBe(true)
      );
      expect(screen.getByText('Try clearing the clipboard again')).toBeTruthy();
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('does not wipe a retained Top-models ranking when the device goes offline', async () => {
    (mockedOpenrouter.fetchCredits as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'Credits unavailable.' })
    );
    (mockedOpenrouter.fetchKeyInfo as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'Key unavailable.' })
    );
    routeAnalytics({
      stats: () => {
        throw new ApiError({ kind: 'server', message: 'Chart unavailable.' });
      },
      previous: () => {
        throw new ApiError({ kind: 'server', message: 'Previous unavailable.' });
      },
      models: () => [
        {
          model: 'anthropic/claude-sonnet-4.5',
          total_usage: 3,
          request_count: 10,
          tokens_prompt: 1000,
          tokens_completion: 500,
        },
      ],
    });

    await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      await act(async () => {});
      // The ranking survives the offline flip; per-section offline states
      // render around it instead of one whole-screen wipe.
      expect(screen.getByText(/claude-sonnet/)).toBeTruthy();
      expect(screen.getByText('Top models')).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('labels a net-zero refund window as net-zero, not as nothing billed', async () => {
    routeAnalytics({
      stats: (input) => {
        const start = new Date(input.timeRange!.start).getTime();
        // Each day nets to zero: a charge and an equal refund in one bucket.
        return [0, 1].flatMap((offset) =>
          [5, -5].map((total) => ({
            date__day: new Date(start + offset * 86_400_000).toISOString(),
            total_usage: total,
            request_count: 10,
            tokens_prompt: 1000,
            tokens_completion: 500,
          }))
        );
      },
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('No net spend in this window')).toBeTruthy());
    expect(screen.queryByText('Nothing was billed in this window.')).toBeNull();
    expect(screen.getByText('Requests')).toBeTruthy();
  });

  it('announces a failed previous-period read exactly once on native', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      previous: () => {
        throw new ApiError({ kind: 'server', message: 'Previous unavailable.' });
      },
    });
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() =>
        expect(screen.getByText(/Couldn't load the previous period/)).toBeTruthy()
      );

      const phraseCalls = announceSpy.mock.calls.filter(
        ([message]) =>
          String(message) === "Couldn't load the previous period — comparisons unavailable"
      );
      expect(phraseCalls).toHaveLength(1);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('announces a section first-load failure as it replaces the skeleton', async () => {
    (mockedOpenrouter.fetchCredits as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'Credits unavailable.' })
    );
    routeAnalytics({ stats: (input) => [fundedRow(input)] });
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText('Credits unavailable.')).toBeTruthy());
      expect(
        announceSpy.mock.calls.some(([message]) => String(message) === 'Credits unavailable.')
      ).toBe(true);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('speaks a Top-models failed switch once, via the freshness flip — not again via the notice', async () => {
    routeAnalytics({
      stats: (input) => [fundedRow(input)],
      models: () => [
        {
          model: 'anthropic/claude-sonnet-4.5',
          total_usage: 3,
          request_count: 10,
          tokens_prompt: 1000,
          tokens_completion: 500,
        },
      ],
    });
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText(/claude-sonnet/)).toBeTruthy());

      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (input: AnalyticsInput) => {
          if (input.dimensions?.includes('model')) {
            throw new ApiError({ kind: 'server', message: 'Ranking unavailable.' });
          }
          return response([fundedRow(input)].map((row) => projectRow(row, input)));
        }
      );
      announceSpy.mockClear();
      await fireEvent.press(screen.getByText('30D'));

      await waitFor(() =>
        expect(
          screen.getByLabelText('Retry loading the top models for the requested window')
        ).toBeTruthy()
      );
      const announced = announceSpy.mock.calls.map(([message]) => String(message));
      // The notice's own phrase is not announced (alert={false}); the
      // FreshnessNote refresh-failed flip carries the single announcement.
      expect(announced.filter((m) => m.includes('showing the previous window'))).toHaveLength(0);
      expect(announced.some((m) => m.includes("Couldn't refresh · showing data from"))).toBe(true);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('dispatches a focus accessibility event for the 90d remedy on Android', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const sendSpy = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent');
    const announceSpy = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      routeAnalytics({
        stats: (input) => [
          {
            date__day: input.timeRange!.start,
            total_usage: 0,
            request_count: 0,
            tokens_prompt: 0,
            tokens_completion: 0,
          },
        ],
      });

      await renderScreen(<OverviewScreen />);
      await waitFor(() => expect(screen.getByText(showNinetyDaysLabel())).toBeTruthy());
      sendSpy.mockClear();
      announceSpy.mockClear();

      await fireEvent.press(screen.getByText(showNinetyDaysLabel()));

      await waitFor(() =>
        expect(announceSpy.mock.calls.some(([m]) => String(m) === showingNinetyDays())).toBe(true)
      );
      // Android's `setAccessibilityFocus` is an empty stub; the remedy must
      // dispatch the focus event instead (announcement kept as fallback).
      expect(sendSpy.mock.calls.some(([, event]) => String(event) === 'focus')).toBe(true);
    } finally {
      sendSpy.mockRestore();
      announceSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('re-arms the secondary latch on a same-tab foreground return, then releases after the hero settles', async () => {
    jest.useFakeTimers();
    const listeners: ((state: string) => void)[] = [];
    const appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _type: string,
      cb: (s: string) => void
    ) => {
      listeners.push(cb);
      return { remove: jest.fn() };
    }) as never);
    const originalState = AppState.currentState;
    (AppState as { currentState: string | null }).currentState = 'active';
    try {
      jest.setSystemTime(new Date('2026-01-08T10:00:00.000Z'));
      let heroCalls = 0;
      let releaseHero: () => void = () => undefined;
      analyticsCalls.length = 0;
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (input: AnalyticsInput) => {
          analyticsCalls.push({
            metrics: [...input.metrics],
            dimensions: input.dimensions ? [...input.dimensions] : undefined,
            timeRange: input.timeRange,
            granularity: input.granularity,
            limit: input.limit,
            groupLimit: input.groupLimit,
            orderBy: input.orderBy ? { ...input.orderBy } : undefined,
          });
          if (input.dimensions?.includes('model')) return response([]);
          if (input.timeRange?.start !== currentWindowStart()) {
            return response([fundedRow(input)].map((row) => projectRow(row, input)));
          }
          heroCalls += 1;
          if (heroCalls === 1) {
            return response([fundedRow(input)].map((row) => projectRow(row, input)));
          }
          return response(
            await new Promise<Record<string, unknown>[]>((resolve) => {
              releaseHero = () => resolve([fundedRow(input)].map((row) => projectRow(row, input)));
            })
          );
        }
      );
      const secondaryCalls = () =>
        analyticsCalls.filter(
          (call) =>
            call.dimensions?.includes('model') || call.timeRange?.start !== currentWindowStart()
        ).length;
      const fireAppState = (state: string) => {
        (AppState as { currentState: string | null }).currentState = state;
        for (const cb of [...listeners]) cb(state);
      };

      await renderScreen(<OverviewScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(listeners.length).toBeGreaterThan(0);
      expect(secondaryCalls()).toBeGreaterThan(0);

      // Background, then foreground on the SAME tab — nav focus never
      // flips. The latch must still re-arm for the stale hero.
      jest.setSystemTime(new Date('2026-01-08T10:00:31.000Z'));
      const before = secondaryCalls();
      await act(async () => {
        fireAppState('background');
      });
      await act(async () => {
        fireAppState('active');
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });

      expect(secondaryCalls()).toBe(before);

      await act(async () => {
        releaseHero();
        await jest.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(secondaryCalls()).toBeGreaterThan(before);
    } finally {
      (AppState as { currentState: string | null }).currentState = originalState;
      appStateSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
