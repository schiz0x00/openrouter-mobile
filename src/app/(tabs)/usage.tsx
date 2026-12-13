/**
 * Usage — the analytics tab.
 *
 * This is the only screen in the app built on `POST /analytics/query`, and the
 * only one that can show spend for a range other than "the last 30 completed
 * UTC days". Three facts shape everything below:
 *
 *   1. **It needs a Management key.** Not a regular inference key — those are
 *      rejected by `/analytics/*` outright. The gate is `useCan('analytics.query')`
 *      and the degraded state is a `ManagementGate`, never a 403 and never a spinner
 *      over a chart that will never load.
 *   2. **Rows have dynamic columns.** Money is `total_usage`, tokens are
 *      `tokens_total` / `tokens_prompt` / `tokens_completion`, the time bucket is
 *      `date__<unit>` *or* `created_at__<unit>` depending on which backing table
 *      the query resolved to. `adaptRows` (from `lib/analytics/rows.ts`, shared
 *      with the Overview tab) normalises those names onto the columns the
 *      analytics helpers already read, so no helper has to be forked and no
 *      cell is altered.
 *   3. **`metadata.truncated` means the totals on this screen are wrong.** A
 *      top-N cut that is not surfaced is the single worst bug a spend dashboard
 *      can have, so the notice is rendered above the range selector, not buried
 *      in a footnote.
 */

import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, findNodeHandle, StyleSheet, View } from 'react-native';

import { DonutChart, RankedBars, TimeSeriesChart } from '../../components/charts';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ManagementGate } from '../../components/ManagementGate';
import { VendorLogo } from '../../components/VendorLogo';
import {
  announce,
  Button,
  Chip,
  EmptyState,
  ErrorState,
  NoKeyState,
  Notice,
  PreviousWindowNote,
  Screen,
  ScreenTitle,
  Section,
  SectionHeader,
  Segmented,
  Skeleton,
  SkeletonChart,
  isOfflinePending,
  SkeletonBars,
  SkeletonList,
  SkeletonPulse,
  Stat,
  Surface,
  Text,
} from '../../components/ui';
import { NO_KEY_HEADLINES } from '../../components/ui/States';

import { ApiError, toApiError } from '../../lib/api/errors';
import { adaptRows, DIMENSIONS } from '../../lib/analytics/rows';
import {
  buildRanked,
  buildTimeSeries,
  describeShape,
  peakPoint,
  type RankedItem,
  trendDirection,
  trendWord,
} from '../../lib/analytics/series';
import { summarizeRows } from '../../lib/analytics/summary';
import {
  buildTimeRange,
  formatBucketLabel,
  formatTimestamp,
  RANGE_OPTIONS,
  type RangeKey,
  type TimeRange,
} from '../../lib/format/dates';
import {
  formatDuration,
  formatDurationAxis,
  formatInteger,
  formatMoney,
  formatPercent,
  formatTokens,
} from '../../lib/format/numbers';
import { useQueryClient } from '@tanstack/react-query';
import {
  settleOrPaused,
  useAnalytics,
  useAnalyticsMeta,
  useNowBucket,
  useProviderIcons,
} from '../../hooks/queries';
import { useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import { useAnalyticsRangeStore } from '../../state/analyticsRange';
import {
  useCan,
  useCredentialEpoch,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../../state/credential';
import { useTheme } from '../../theme/ThemeProvider';

/* ------------------------------------------------------------- vocabulary -- */

type MetricKey = 'spend' | 'requests' | 'tokens' | 'latency';

interface MetricDef {
  /** Segment label. */
  label: string;
  /**
   * Candidate column names, most likely first. `/analytics/meta` is the
   * authority — OpenRouter ships no closed enum — so the first candidate the
   * account's meta advertises wins, and the documented name is the fallback.
   */
  candidates: readonly string[];
  format: (value: number) => string;
  /**
   * Whether the period figure is the *sum* of the buckets or their *mean*.
   * Latency is a per-bucket average, so summing it would report a quantity that
   * means nothing — this flag is what keeps the headline honest.
   */
  aggregate: 'total' | 'mean';
  /** One line under the headline: what the number counts, not what it equals. */
  explain: string;
  /**
   * §7.2's verdict when the window genuinely recorded nothing for this metric.
   * Two of these are the spec's own sentences — *"No requests in this period."*
   * and *"No spend recorded in this period."* — and it asks for them
   * *differently* on purpose: a window with free-model traffic has requests and
   * no spend, and one sentence covering both would state the wrong one.
   * `buildTimeSeries` zero-fills every bucket, so "all zeros" is only knowable
   * from `peak`.
   */
  empty: string;
}

const METRIC_DEFS: Record<MetricKey, MetricDef> = {
  spend: {
    label: 'Spend',
    candidates: ['total_usage', 'cost', 'usage'],
    format: (v) => formatMoney(v),
    aggregate: 'total',
    explain: 'Credits charged across every model and provider in this range, in USD.',
    empty: 'No spend recorded in this period.',
  },
  requests: {
    label: 'Requests',
    candidates: ['request_count', 'requests'],
    format: (v) => formatInteger(v),
    aggregate: 'total',
    explain: 'Every request OpenRouter routed for this account in this range.',
    empty: 'No requests in this period.',
  },
  tokens: {
    label: 'Tokens',
    candidates: ['tokens_total', 'total_tokens'],
    format: (v) => formatTokens(v),
    aggregate: 'total',
    explain: 'Prompt plus completion tokens, including reasoning and cached tokens.',
    empty: 'No tokens recorded in this period.',
  },
  latency: {
    label: 'Latency',
    candidates: ['avg_latency', 'latency'],
    format: (v) => formatDuration(v),
    aggregate: 'mean',
    explain:
      'Average time to a result, weighted by requests in each day or hour. An average, not a total.',
    empty: 'No latency recorded in this period.',
  },
};

const METRIC_OPTIONS: readonly { value: MetricKey; label: string }[] = (
  ['spend', 'requests', 'tokens', 'latency'] as const
).map((key) => ({ value: key, label: METRIC_DEFS[key].label }));

const RANGE_SEGMENTS = RANGE_OPTIONS.map((r) => ({ value: r.key, label: r.shortLabel }));

/**
 * Bars drawn before `buildRanked` folds the remainder into a single "N more"
 * row. That collapsed row is what makes the bars' shares add up to 100%, so a
 * renderer that caps at `BAR_LIMIT` silently drops the honest total and shows
 * bars summing to less than the period. Every call site therefore passes
 * `maxRows={BAR_LIMIT + 1}`.
 */
const BAR_LIMIT = 8;

/**
 * OpenRouter caps latency metrics and the per-generation dimensions
 * (including `provider`) to 31-day windows. Asking for them over a 90-day range
 * is a 400, not an empty result — so they are not requested, and the UI says
 * why rather than showing an empty breakdown.
 */
const LONG_RANGE_CAP_MS = 31 * 86_400_000;

/** Ranges in widening order, for the empty chart's "View wider range" step. */
const RANGE_ORDER: readonly RangeKey[] = ['24h', '7d', '30d', '90d'];

/** Leading vendor mark in a ranked model row (visual#8: 20–24px scan glyph). */
const MODEL_LOGO_SIZE = 20;

/* ------------------------------------------------------------------ rows -- */

/**
 * Column normalisation now lives in `lib/analytics/rows.ts` as `adaptRows`.
 *
 * It used to be a private copy here, which is how two screens came to disagree
 * about the same quantity: Overview asked for a metric this screen did not
 * know about, and neither screen shared the other's renaming rules. One
 * implementation, imported by both, is the fix.
 */

/* --------------------------------------------------------------- helpers -- */

function bucketWord(granularity: 'hour' | 'day' | 'week'): string {
  return granularity === 'hour' ? 'hour' : granularity === 'week' ? 'week' : 'day';
}

function plural(word: string, count: number): string {
  return `${word}${count === 1 ? '' : 's'}`;
}

/** `author/slug` -> `author`, for the ranked row's vendor mark. */
function vendorOfModel(id: string): string {
  const head = id.split('/')[0];
  return head && head.length > 0 ? head : id;
}

/**
 * The secondary line under a ranked row's value. The share exists only
 * against a positive grand total — at exactly $0 every row is ranked by the
 * secondary metric instead, and a printed "0%" twelve times over is the
 * wall this screen used to show (visual#2/#18). `RankedBars` strips a bare
 * percent segment in the same case; omitting it here keeps the caller's
 * intent — and the accessibility summary built from it — honest too.
 */
/**
 * Zero-spend re-valuation for the bars only (never the donut/modelItems):
 * when spend has no share, the primary column becomes tokens (models /
 * providers) or requests (keys), falling back to requests when tokens are
 * also all zero. Returns the metric name for titles/formatters.
 */
function revalueZeroSpend(
  bars: readonly RankedItem[],
  primary: 'tokens' | 'requestCount'
): { items: RankedItem[]; metric: 'tokens' | 'requests' | null } {
  if (bars.length === 0 || bars[0]?.hasShare !== false) return { items: [...bars], metric: null };
  if (!bars.every((i) => i.value === 0)) return { items: [...bars], metric: null };
  const primaryTotal = bars.reduce((s, i) => s + i[primary], 0);
  const metric: 'tokens' | 'requests' =
    primary === 'requestCount' || primaryTotal <= 0 ? 'requests' : 'tokens';
  const items = bars.map((i) => ({ ...i, value: metric === 'tokens' ? i.tokens : i.requestCount }));
  return { items, metric };
}

function rankedDetail(item: RankedItem, secondary: string | undefined): string | undefined {
  const parts = [item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined, secondary];
  const kept = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return kept.length > 0 ? kept.join(' · ') : undefined;
}

/* ---------------------------------------------------------------- screen -- */

export default function UsageScreen() {
  const theme = useTheme();
  const router = useRouter();

  const tier = useCredentialTier();
  const connected = useIsConnected();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialHydrated = useCredentialStore((s) => s.hydrated);
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const canQuery = useCan('analytics.query');
  // Blurred at launch, so its requests wait for the Overview's; see
  // `useTabWarm`. Only the *requests* wait: the gate below still renders
  // from the capability alone, so a tab opened early shows its skeletons and
  // never a wrong state. Within that warm tick, meta + the primary series go
  // first and the breakdowns stagger behind the series settling — see
  // `breakdownsEnabled` below.
  const warm = useTabWarm();
  const online = useIsOnline();
  const queriesEnabled = canQuery && connected && warm;

  // The Usage window is the shared per-tab store's `usage` scope (seeded
  // 30D), not a private `useState`: Overview owns the `overview` scope the
  // same way, and each screen labels its window once so the independence
  // between the two tabs is honest.
  const range = useAnalyticsRangeStore((state) => state.usageRange);
  const setRangeForScope = useAnalyticsRangeStore((state) => state.setRange);
  const setRange = useCallback(
    (next: RangeKey) => {
      setRangeForScope('usage', next);
    },
    [setRangeForScope]
  );
  // Hoisted once for the ranked model rows' vendor marks, so nine logos are
  // one map build rather than nine query subscribers (VendorLogo `icons`).
  const providerIcons = useProviderIcons(warm);

  const [metric, setMetric] = useState<MetricKey>('spend');
  const [refreshing, setRefreshing] = useState(false);
  // Busy state for an explicit retry from the checking gate below. The
  // store's `isRevalidating` only covers a probe against an *already
  // connected* credential; a first check (or a checking state carrying a
  // stored profile) never sets it, so keying the retry button off it alone
  // left the button enabled with no progress while the probe ran — and the
  // next tap claimed a fresh supersession token over the one in flight.
  const credentialRetryInFlightRef = useRef(false);
  const [credentialRetrying, setCredentialRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (credentialRetryInFlightRef.current) return;
    credentialRetryInFlightRef.current = true;
    setCredentialRetrying(true);
    try {
      await verifyCredential();
    } finally {
      credentialRetryInFlightRef.current = false;
      setCredentialRetrying(false);
    }
  }, [verifyCredential]);

  // One memoised window serves both the request and the chart grid — but it
  // rolls with its bucket (hourly for 24h, at UTC midnight for the day
  // ranges), exactly as `useOverviewAnalytics` does for Overview. Memoising
  // on `[range]` alone froze the window at selection time: `NativeTabs`
  // keeps this screen mounted all session, so after the hour/midnight the
  // queries kept asking about a stale window whose end had aged out of the
  // range. The bucket re-derives synchronously when the queries re-enable
  // after a parked period (see `useNowBucket`).
  const bucket = useNowBucket(range, queriesEnabled);
  const timeRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);

  const within31Days = timeRange.end.getTime() - timeRange.start.getTime() <= LONG_RANGE_CAP_MS;

  /* ------------------------------------------------------------- columns -- */

  const metaQuery = useAnalyticsMeta(tier, queriesEnabled);
  const knownMetrics = useMemo(() => {
    const metrics = metaQuery.data?.metrics;
    if (!metrics || metrics.length === 0) return null;
    return new Set(metrics.map((m) => m.name));
  }, [metaQuery.data]);

  const columns = useMemo(() => {
    const pick = (candidates: readonly string[]): string => {
      if (!knownMetrics) return candidates[0] ?? '';
      return candidates.find((c) => knownMetrics.has(c)) ?? '';
    };
    return {
      spend: pick(METRIC_DEFS.spend.candidates),
      requests: pick(METRIC_DEFS.requests.candidates),
      tokens: pick(METRIC_DEFS.tokens.candidates),
      latency: pick(METRIC_DEFS.latency.candidates),
    };
  }, [knownMetrics]);

  /**
   * The token columns the rankings are ordered by when spend ties at zero.
   * `buildRanked` reads prompt + completion tokens (never `tokens_total`),
   * so a ranking that wants its `tieBreak: 'tokens'` order — and its
   * "N tok" detail — must actually request them. Filtered by the account's
   * advertised metrics like the series set below; when neither is
   * advertised they are simply not requested and the tie-break falls
   * through to request counts rather than failing the whole ranking.
   */
  const rankingTokenMetrics = useMemo((): string[] => {
    const wanted = ['tokens_prompt', 'tokens_completion'];
    if (!knownMetrics) return wanted;
    return wanted.filter((column) => knownMetrics.has(column));
  }, [knownMetrics]);

  /**
   * One query serves all four metrics — switching the segment re-reads a column
   * that is already in memory rather than spending another round trip on a
   * metered, Management-key endpoint.
   *
   * The prompt and completion token columns come along even though the headline
   * only needs `tokens_total`, because the per-request card divides them by the
   * request count. A metric that is not requested reads back as a hard zero, and
   * "0% reasoning share" is a much worse thing to show than "—".
   */
  const seriesMetrics = useMemo(() => {
    const wanted = [
      columns.spend,
      columns.requests,
      columns.tokens,
      'tokens_prompt',
      'tokens_completion',
      'reasoning_tokens',
      ...(within31Days ? [columns.latency] : []),
    ].filter((c): c is string => c.length > 0);
    const supported = knownMetrics ? wanted.filter((c) => knownMetrics.has(c)) : wanted;
    // If meta disagrees with every candidate, still ask for the documented
    // names: an honest "no data" beats a screen that never loads.
    return supported.length > 0 ? supported : wanted;
  }, [columns, knownMetrics, within31Days]);

  /* ------------------------------------------------------------- queries -- */

  // `timeRange` — not `range` — is passed to every query. Passing the key made
  // the hook build its *own* range with `new Date()`, so the window the
  // server was asked about and the window `buildTimeSeries` zero-fills drifted
  // apart by the elapsed milliseconds on every range change, and on every
  // refetch. One object, used by both, is the fix.
  const seriesQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: seriesMetrics,
    enabled: queriesEnabled,
    limit: 2000,
  });

  /**
   * Stagger the secondary breakdowns behind the primary series read.
   *
   * Meta + series are the above-the-fold pair (meta is day-cached and tiny;
   * the series *is* the hero chart), so they keep the warm tick. The three
   * breakdowns — model, provider, per-key — wait until that first series
   * read settles (success *or* error: a failed chart must not strand the
   * breakdowns, which answer independently and render their own states),
   * with a bounded fallback so a hung primary cannot hold them forever.
   * Firing all five `POST /analytics/query` bodies on one tick spends the
   * radio and the JS thread parsing four below-the-fold payloads before
   * the chart the user is actually looking at can paint.
   *
   * The latch is per credential episode (epoch + tier): a reconnect under
   * a new epoch re-keys every query, and that burst is staggered again.
   * It is *not* reset by a range switch or a window roll — those keep
   * serving placeholder rows, so the breakdowns keep fetching alongside
   * the series instead of blanking to skeletons mid-switch. Query keys
   * are untouched: only `enabled` moves.
   */
  const epoch = useCredentialEpoch();
  const latchEpisode = `${epoch}:${tier ?? 'none'}`;
  const [breakdownsReady, setBreakdownsReady] = useState(false);
  const [latchEpisodeSeen, setLatchEpisodeSeen] = useState(latchEpisode);
  // Render-phase adjustment (the `useTabWarm`/`frozenSeriesRange` pattern):
  // a new episode re-arms the latch before the commit that would otherwise
  // enable the breakdowns on the new epoch's query keys.
  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setBreakdownsReady(false);
  }
  const seriesSettled = seriesQuery.isSuccess || seriesQuery.isError;
  // Same render-phase pattern for the settle itself: the latch flips before
  // the commit that renders the settled series, so the breakdowns enable in
  // that commit — after the primary fetch has already been issued/served.
  if (seriesSettled && !breakdownsReady) setBreakdownsReady(true);
  useEffect(() => {
    if (!queriesEnabled || breakdownsReady) return;
    const fallback = setTimeout(() => setBreakdownsReady(true), 3_000);
    return () => clearTimeout(fallback);
  }, [queriesEnabled, breakdownsReady, latchEpisode]);
  const breakdownsEnabled = queriesEnabled && breakdownsReady;

  // Carry the window with the data, as Overview does. While a range switch
  // is in flight `seriesQuery.data` still holds the *previous* window's
  // rows, but `timeRange` above is already the new window — rebuilding the
  // series against it clamps every out-of-window bucket into the new first
  // bucket, fabricating the first point, the peak and the caption. Freezing
  // the last settled window and building the series on *its* grid while
  // placeholder data is served keeps the chart, its peak and its label
  // describing the window the rows were actually read over. (Metric switches
  // are unaffected: they re-read a column of the same rows, so the frozen
  // grid still applies.)
  // Render-phase adjustment (the `useNowBucket` pattern): a settled read
  // re-freezes the window before the commit that renders it, so a later
  // placeholder render already holds the previous window.
  const [frozenSeriesRange, setFrozenSeriesRange] = useState<TimeRange | null>(null);
  if (
    !seriesQuery.isPlaceholderData &&
    seriesQuery.data !== undefined &&
    frozenSeriesRange !== timeRange
  ) {
    setFrozenSeriesRange(timeRange);
  }
  const displayedRange =
    seriesQuery.isPlaceholderData && frozenSeriesRange ? frozenSeriesRange : timeRange;
  const isWeeklyRange = displayedRange.granularity === 'week';

  const modelQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [columns.spend, columns.requests, ...rankingTokenMetrics],
    dimensions: [DIMENSIONS.model],
    orderBy: columns.spend ? { field: columns.spend, direction: 'desc' } : undefined,
    // A ranking, not a series: without a granularity the engine returns one row
    // per model across the whole window. With one, `limit: 200` is a cap on
    // (bucket × model) pairs, so a busy account's period total silently
    // excluded every model that lost a bucket — and the donut's centre figure
    // is the sum of those rows.
    granular: false,
    enabled: breakdownsEnabled && columns.spend.length > 0,
    limit: 200,
  });

  const providerQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [columns.spend, columns.requests, ...rankingTokenMetrics],
    dimensions: [DIMENSIONS.provider],
    orderBy: columns.spend ? { field: columns.spend, direction: 'desc' } : undefined,
    granular: false,
    enabled: breakdownsEnabled && within31Days && columns.spend.length > 0,
    limit: 100,
  });

  const keyQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [columns.spend, columns.requests],
    dimensions: [DIMENSIONS.apiKey],
    orderBy: columns.spend ? { field: columns.spend, direction: 'desc' } : undefined,
    granular: false,
    enabled: breakdownsEnabled && columns.spend.length > 0,
    limit: 100,
  });

  const queryClient = useQueryClient();
  const refreshInFlightRef = useRef(false);
  const refresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setRefreshing(true);
    try {
      const tasks = [seriesQuery, modelQuery, providerQuery, keyQuery, metaQuery]
        .filter((q) => q.isEnabled)
        .map((q) => q.refetch());
      await settleOrPaused(queryClient, tasks);
    } finally {
      refreshInFlightRef.current = false;
      setRefreshing(false);
    }
  }, [queryClient, seriesQuery, modelQuery, providerQuery, keyQuery, metaQuery]);

  /* --------------------------------------------------------------- data -- */

  const seriesRows = useMemo(() => adaptRows(seriesQuery.data?.rows ?? []), [seriesQuery.data]);
  const modelRows = useMemo(() => adaptRows(modelQuery.data?.rows ?? []), [modelQuery.data]);
  const providerRows = useMemo(
    () => adaptRows(providerQuery.data?.rows ?? []),
    [providerQuery.data]
  );
  const keyRows = useMemo(() => adaptRows(keyQuery.data?.rows ?? []), [keyQuery.data]);

  const def = METRIC_DEFS[metric];
  const metricColumn = columns[metric];

  const series = useMemo(
    () =>
      buildTimeSeries(seriesRows, {
        valueColumn: metricColumn,
        // The displayed (possibly frozen previous) window — never the
        // freshly selected one while placeholder rows are on screen.
        range: displayedRange,
        // Only a *rate* metric needs weighting; for a total the weight would
        // be 1 anyway, and this keeps the additive path untouched.
        weightColumn:
          def.aggregate === 'mean' && columns.requests.length > 0 ? columns.requests : undefined,
      }),
    [seriesRows, metricColumn, displayedRange, def.aggregate, columns.requests]
  );

  /*
   * See the note on Overview: the chart memoises its path, its accessibility
   * summary and its pan gesture on these two arrays, and inline `.map()`
   * allocated new ones on every render, so none of those memos ever hit.
   */
  const chartTimestamps = useMemo(() => series.points.map((p) => p.t), [series]);
  const chartValues = useMemo(() => series.points.map((p) => p.v), [series]);

  const seriesSummary = useMemo(() => summarizeRows(seriesRows), [seriesRows]);

  // The donut needs *every* model so its centre total is the whole range; the
  // bars need a top 8 with the remainder folded into one honest "N more" row.
  //
  // "Every" means every model the query returned, and the query asks for 200.
  // An account with more than 200 models in a window therefore gets a donut
  // whose centre figure excludes the rest. The top-of-screen truncated
  // notice says so, but it scrolls away long before the donut — so the donut
  // itself labels a truncated centre as a *partial* total and carries its
  // own truncation note underneath, rather than claiming the period total
  // for a capped sum.
  // Every ranking carries its tie-break metric: at an all-zero grand total
  // spend cannot order anything, so tokens (models/providers) and requests
  // (keys) do — and the section titles below name the metric that ordered
  // them, instead of claiming a spend ranking over identical $0.00 rows.
  const modelItems = useMemo(
    () =>
      buildRanked(modelRows, {
        dimension: DIMENSIONS.model,
        valueColumn: columns.spend,
        collapseRest: false,
        tieBreak: 'tokens',
      }),
    [modelRows, columns.spend]
  );
  const modelBars = useMemo(
    () =>
      buildRanked(modelRows, {
        dimension: DIMENSIONS.model,
        valueColumn: columns.spend,
        limit: BAR_LIMIT,
        collapseRest: true,
        tieBreak: 'tokens',
      }),
    [modelRows, columns.spend]
  );

  // Positive-only total: the donut gate/centre must agree with the donut's
  // own filtered total, so a refunded model cannot hide real positive spend.
  const modelPositiveTotal = useMemo(
    () => modelItems.reduce((sum, item) => sum + (item.value > 0 ? item.value : 0), 0),
    [modelItems]
  );

  const providerBars = useMemo(
    () =>
      buildRanked(providerRows, {
        dimension: DIMENSIONS.provider,
        valueColumn: columns.spend,
        limit: BAR_LIMIT,
        collapseRest: true,
        tieBreak: 'tokens',
      }),
    [providerRows, columns.spend]
  );

  const keyBars = useMemo(
    () =>
      buildRanked(keyRows, {
        dimension: DIMENSIONS.apiKey,
        valueColumn: columns.spend,
        limit: BAR_LIMIT,
        collapseRest: true,
        tieBreak: 'requests',
      }),
    [keyRows, columns.spend]
  );

  const modelDisplay = useMemo(() => revalueZeroSpend(modelBars, 'tokens'), [modelBars]);
  const providerDisplay = useMemo(() => revalueZeroSpend(providerBars, 'tokens'), [providerBars]);
  const maskedKeyBars = useMemo(
    () =>
      keyBars.map((item) =>
        /^[a-f0-9]{64}$/i.test(item.label)
          ? { ...item, label: `Key ••••${item.label.slice(-4)}` }
          : item
      ),
    [keyBars]
  );
  const keyDisplay = useMemo(
    () => revalueZeroSpend(maskedKeyBars, 'requestCount'),
    [maskedKeyBars]
  );

  // Section titles name the ordering metric whenever spend cannot: a header
  // that still says only "Spend by model" over eight $0.00 rows claims an
  // order the rows do not have.
  const modelSectionTitle = 'Spend by model';
  const providerSectionTitle = 'Spend by provider';
  const keySectionTitle = 'Spend by API key';
  const donutSectionTitle = 'Cost share by model';
  const modelAllZero = modelBars.length > 0 && modelBars.every((i) => i.value === 0);
  const providerAllZero = providerBars.length > 0 && providerBars.every((i) => i.value === 0);
  const keyAllZero = keyBars.length > 0 && keyBars.every((i) => i.value === 0);
  const modelHasNegatives = modelItems.some((i) => i.value < 0);

  /* --------------------------------------------------------- truncation -- */

  /**
   * §6.9's "refresh failed, cache valid" treatment needs two facts: the newest
   * successful read (for the age) and a failed *background* retry whose earlier
   * data is still on screen. `query.error !== null && query.data !== undefined`
   * is that state exactly — TanStack v5 keeps the cached rows and sets `error`,
   * while a failure with nothing cached renders its own `ErrorState` in the
   * section it belongs to. Reading `isError` alone would classify both cases
   * the same way, which is how a stale screen ends up claiming to be current.
   */
  const freshness = useMemo(() => {
    const stamps = [
      seriesQuery.dataUpdatedAt,
      modelQuery.dataUpdatedAt,
      providerQuery.dataUpdatedAt,
      keyQuery.dataUpdatedAt,
    ].filter((value) => typeof value === 'number' && value > 0);
    return stamps.length > 0 ? Math.max(...stamps) : null;
  }, [
    seriesQuery.dataUpdatedAt,
    modelQuery.dataUpdatedAt,
    providerQuery.dataUpdatedAt,
    keyQuery.dataUpdatedAt,
  ]);

  const staleError = useMemo(() => {
    const failed = [seriesQuery, modelQuery, providerQuery, keyQuery]
      .filter((query) => query.error !== null && query.data !== undefined)
      .sort((a, b) => (b.errorUpdatedAt ?? 0) - (a.errorUpdatedAt ?? 0))[0];
    return failed?.error ? toApiError(failed.error) : null;
  }, [seriesQuery, modelQuery, providerQuery, keyQuery]);

  const truncatedSections = useMemo(() => {
    const sections: string[] = [];
    if (seriesQuery.data?.truncated) sections.push('the trend');
    if (modelQuery.data?.truncated) sections.push('the model breakdown');
    if (providerQuery.data?.truncated) sections.push('the provider breakdown');
    if (keyQuery.data?.truncated) sections.push('the per-key breakdown');
    return sections;
  }, [seriesQuery.data, modelQuery.data, providerQuery.data, keyQuery.data]);

  /**
   * Total first-load failure: no section answered and at least three failed.
   * Per-section `ErrorState`s are right for a partial failure, but when
   * nothing loaded they stack five identical warning blocks (the model
   * query's error even rendered twice, once for the donut and once for its
   * bars). One screen-level state with one batch retry replaces the stack;
   * a single failed section keeps its own error where it belongs.
   */
  const sectionQueries = [seriesQuery, modelQuery, providerQuery, keyQuery];
  const erroredSections = sectionQueries.filter(
    (query) => query.error !== null && query.data === undefined
  );
  const anySectionData = sectionQueries.some((query) => query.data !== undefined);
  const totalFailureError =
    !anySectionData && erroredSections.length >= 3 && erroredSections[0]?.error
      ? toApiError(erroredSections[0].error)
      : null;

  /**
   * Offline first load: every section is still pending with nothing cached,
   * and the reads are paused (or the device reports no connection at all).
   * Paused queries never error, so without this the screen would hold its
   * section skeletons indefinitely — the `totalFailureError` branch only
   * counts failures. Same treatment Overview, Models and Keys already have.
   */
  const offlinePending =
    !anySectionData &&
    sectionQueries.every((query) => query.isPending && (query.fetchStatus === 'paused' || !online));

  /* ------------------------------------------------------------ headline -- */

  /**
   * The headline for a rate metric is the *request-weighted* mean, not
   * `series.mean`. `series.mean` divides the sum of per-bucket averages by the
   * number of calendar buckets, so a range with one 5,000 ms request on one day
   * and 1,000 fast requests on another reports a number an order of magnitude
   * too high — and `buildTimeSeries` zero-fills every quiet day, which dilutes
   * it further. `weightedMean` is `null` when no weight was available, which
   * renders as a dash rather than a fabricated average.
   */
  const latencyMean = series.weightedMean;
  const headlineValue = def.aggregate === 'mean' ? latencyMean : series.windowTotal;
  const latencyUnavailable = metric === 'latency' && !within31Days;
  /**
   * No figure can be stated, for one of four reasons: the account's metadata
   * does not list the column at all, no returned row carried it, the window is
   * past the metric's 31-day ceiling, or a *rate* has values but no weights to
   * average them with.
   *
   * The last case used to render `def.format(headlineValue ?? 0)` — "0 ms" —
   * which is a measurement of nothing dressed up as a measurement of something,
   * and the caption underneath it said the opposite ("the mean is per bucket").
   * A metric that cannot be computed is unavailable, and unavailable is "—".
   */
  const metricUnavailable =
    metricColumn.length === 0 || !series.hasValue || latencyUnavailable || headlineValue === null;
  const headline = metricUnavailable ? '—' : def.format(headlineValue);
  const hasData = series.hasNonZero;
  /**
   * The conditions the chart is rendered under, named once: a successful read
   * that carried the metric's column and recorded something in it. The caption
   * under the chart belongs to the same set — a shape sentence about an
   * all-zero series, or about a metric nobody reported, describes a chart that
   * is not on screen.
   */
  const chartReady =
    seriesQuery.data !== undefined && metricColumn.length > 0 && series.hasValue && hasData;
  // The previous range's rows, kept on screen while the new ones load.
  const switching = seriesQuery.isPlaceholderData;
  const wasSwitchingRef = useRef(switching);
  useEffect(() => {
    const wasSwitching = wasSwitchingRef.current;
    wasSwitchingRef.current = switching;
    if (!wasSwitching && switching) {
      announce('Showing previous window while the new range loads');
    } else if (wasSwitching && !switching) {
      announce(`Now showing the ${displayedRange.label} trend`);
    }
  }, [switching, displayedRange.label]);
  const firstMetricRef = useRef(true);
  useEffect(() => {
    if (firstMetricRef.current) {
      firstMetricRef.current = false;
      return;
    }
    announce(`${def.label}: ${headline}`);
  }, [metric]); // eslint-disable-line react-hooks/exhaustive-deps
  // The spend-free chart's "Show requests" remedy destroys itself when
  // pressed — switching the metric unmounts the focused button and SR
  // focus falls to the top of the screen (the range remedy is already
  // covered by the range-switch announce above). Pending-focus flag:
  // set by the remedy, consumed once the requests commit lands, moving
  // focus to the chart section (iOS `setAccessibilityFocus`; a no-op
  // stub on Android) and announcing the new state on every platform,
  // per Sheet.tsx's split — mirroring the Overview remedy.
  const chartSectionRef = useRef<View>(null);
  const remedyFocusPendingRef = useRef(false);
  useEffect(() => {
    if (!remedyFocusPendingRef.current || metric !== 'requests') return;
    remedyFocusPendingRef.current = false;
    const node = chartSectionRef.current ? findNodeHandle(chartSectionRef.current) : null;
    const target = node ?? chartSectionRef.current;
    if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    announce('Now showing requests');
  }, [metric]);
  const unit = bucketWord(displayedRange.granularity);
  const peak = peakPoint(series);

  /**
   * Free-model traffic under the Spend metric: the $0.00 hero is demoted to
   * a caption and the real activity (requests, tokens) takes the display
   * slot. `spendFree` is the pure summary's verdict — requests happened and
   * every one cost nothing — so an empty window never claims to be free.
   */
  const showFreeSpend = metric === 'spend' && seriesSummary.spendFree && !metricUnavailable;

  /** The next wider range for the empty chart's remedy, if one exists. */
  const widerIndex = RANGE_ORDER.indexOf(range);
  const nextWiderRange: RangeKey | undefined =
    widerIndex >= 0 && widerIndex < RANGE_ORDER.length - 1
      ? RANGE_ORDER[widerIndex + 1]
      : undefined;

  const chartA11y = useMemo(() => {
    if (latencyUnavailable) return 'Latency is not available over 90 days';
    if (metricColumn.length === 0 || !series.hasValue)
      return `This account does not report a ${def.label.toLowerCase()} metric`;
    if (series.points.length === 0)
      return `No ${def.label.toLowerCase()} data in the ${displayedRange.label.toLowerCase()}`;
    if (!hasData)
      return `No ${def.label.toLowerCase()} recorded in the ${displayedRange.label.toLowerCase()}`;
    const aggregate = def.aggregate === 'mean' ? 'mean' : 'total';
    return [
      `${def.label} across ${series.points.length} ${plural(unit, series.points.length)}`,
      `${aggregate} ${headline}`,
      `peak ${def.format(peak?.v ?? series.peak)}`,
      describeShape(series),
    ].join(', ');
  }, [
    metricColumn,
    def,
    series,
    displayedRange.label,
    hasData,
    headline,
    unit,
    latencyUnavailable,
    peak,
  ]);

  const openModelLockRef = useRef(0);
  const openModelByKey = useCallback(
    (key: string) => {
      const now = Date.now();
      if (now - openModelLockRef.current < 600) return;
      openModelLockRef.current = now;
      // The "N more" bucket, the donut's folded "Other" slice and
      // OpenRouter's `unknown` are not model ids.
      if (key === '__other__' || key === '__rest__' || !key.includes('/')) return;
      router.push({ pathname: '/model/[id]', params: { id: key } });
    },
    [router]
  );

  const openModel = useCallback(
    (item: RankedItem) => {
      openModelByKey(item.key);
    },
    [openModelByKey]
  );

  /** Latency axis ticks are durations ("250ms", "1.2s"), never bare counts. */
  const formatLatencyTick = useCallback((value: number) => formatDurationAxis(value), []);

  // Stable RankedBars callbacks: fresh inline arrows each render defeat the
  // memoised rows, so every formatter/leading/predicate is keyed only on the
  // re-valued metric it reads (or the icon map for the leading slot).
  const modelMetric = modelDisplay.metric;
  const modelFormatValue = useCallback(
    (v: number) =>
      modelMetric === 'tokens'
        ? formatTokens(v)
        : modelMetric === 'requests'
          ? formatInteger(v)
          : formatMoney(v),
    [modelMetric]
  );
  const modelFormatDetail = useCallback(
    (item: RankedItem) =>
      modelMetric
        ? item.requestCount > 0
          ? `${formatInteger(item.requestCount)} req`
          : undefined
        : rankedDetail(item, item.tokens > 0 ? `${formatTokens(item.tokens)} tok` : undefined),
    [modelMetric]
  );
  const modelLeading = useCallback(
    (item: RankedItem) =>
      item.key === '__other__' ? (
        <View style={styles.logoSpacer} />
      ) : (
        <VendorLogo
          vendor={vendorOfModel(item.key)}
          kind="author"
          size={MODEL_LOGO_SIZE}
          icons={providerIcons}
          transitionMs={0}
        />
      ),
    [providerIcons]
  );
  const isModelPressable = useCallback(
    (item: RankedItem) => item.key !== '__other__' && item.key.includes('/'),
    []
  );
  const providerMetric = providerDisplay.metric;
  const providerFormatValue = useCallback(
    (v: number) =>
      providerMetric === 'tokens'
        ? formatTokens(v)
        : providerMetric === 'requests'
          ? formatInteger(v)
          : formatMoney(v),
    [providerMetric]
  );
  const providerFormatDetail = useCallback(
    (item: RankedItem) =>
      providerMetric
        ? item.requestCount > 0
          ? `${formatInteger(item.requestCount)} req`
          : undefined
        : rankedDetail(item, item.tokens > 0 ? `${formatTokens(item.tokens)} tok` : undefined),
    [providerMetric]
  );
  const keyMetric = keyDisplay.metric;
  const keyFormatValue = useCallback(
    (v: number) => (keyMetric ? formatInteger(v) : formatMoney(v)),
    [keyMetric]
  );
  const keyFormatDetail = useCallback(
    (item: RankedItem) =>
      keyMetric
        ? undefined
        : rankedDetail(
            item,
            item.requestCount > 0 ? `${formatInteger(item.requestCount)} req` : undefined
          ),
    [keyMetric]
  );

  /* ------------------------------------------------------------- render -- */

  if (!connected && !credentialHydrated) {
    return (
      <Screen testID="usage-screen">
        <ScreenTitle title="Usage" />
        <SkeletonList rows={4} accessibilityLabel="Loading keys" />
      </Screen>
    );
  }
  if (!connected && credentialStatus === 'checking') {
    // Busy while probing (this retry) or revalidating (a probe the store is
    // already running for a connected credential that dropped to checking).
    const credentialBusy = credentialRetrying || credentialVerifying;
    return (
      <Screen
        testID="usage-screen"
        onRefresh={() => void retryCredential()}
        refreshing={credentialBusy}
      >
        <ScreenTitle title="Usage" />
        {credentialError ? (
          <ErrorState
            error={credentialError}
            onRetry={() => void retryCredential()}
            busy={credentialBusy}
          />
        ) : (
          <SkeletonList rows={4} accessibilityLabel="Loading keys" />
        )}
      </Screen>
    );
  }
  if (!connected) {
    return (
      <Screen testID="usage-screen">
        <ScreenTitle title="Usage" />
        <NoKeyState
          headline={
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to see usage.'
              : 'Connect a Management key to see spend, requests and tokens.'
          }
          primaryAction={
            <Button
              label="Connect a key"
              block
              onPress={() =>
                router.push({ pathname: '/connect', params: { intent: 'management' } })
              }
            />
          }
        />
      </Screen>
    );
  }

  if (!canQuery) {
    return (
      <Screen testID="usage-screen">
        <ScreenTitle title="Usage" />
        <ManagementGate capability="analytics.query" />
      </Screen>
    );
  }

  return (
    <Screen testID="usage-screen" onRefresh={refresh} refreshing={refreshing}>
      <ScreenTitle title="Usage" />
      <Segmented
        options={RANGE_SEGMENTS}
        value={range}
        onChange={setRange}
        accessibilityLabel="Time range"
      />

      {/* The screen's one freshness line (§6.9): a failed re-read never
          replaces the data, so it has to be said once, here, above the
          content it applies to. The hero below used to print a second
          stamp — from a different query, so the two could disagree — plus
          "day buckets · total across buckets" jargon; both are gone. */}
      <FreshnessNote
        timestamp={freshness}
        suffix={` · ${displayedRange.label}`}
        error={staleError}
      />

      {truncatedSections.length > 0 ? (
        <Notice
          tone="warning"
          level="sunken"
          alert
          title="Results were capped"
          body={`OpenRouter returned a partial result set for ${truncatedSections.join(', ')}. Every total on this screen excludes whatever was cut off, so they understate real usage.${range === '24h' ? '' : ' Shorten the range or split it to get a complete answer.'}`}
        />
      ) : null}

      {offlinePending ? (
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={refresh}
          busy={refreshing}
        />
      ) : totalFailureError ? (
        <ErrorState error={totalFailureError} onRetry={refresh} busy={refreshing} />
      ) : (
        <>
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              {def.label}
            </Text>
            {showFreeSpend ? (
              <>
                <Text variant="captionStrong" tone="secondary">
                  All usage free in this window
                </Text>
                <Text variant="caption" tone="secondary">
                  {def.explain}
                </Text>
                <View style={styles.promotedRow}>
                  <Stat label="Requests" value={formatInteger(seriesSummary.requests)} />
                  <Stat
                    label="Tokens"
                    value={formatTokens(
                      seriesSummary.promptTokens + seriesSummary.completionTokens
                    )}
                  />
                </View>
              </>
            ) : (
              <>
                <Text
                  variant="display"
                  accessibilityLabel={`${def.label}: ${headline}, ${def.explain}`}
                >
                  {headline}
                </Text>
                <Text
                  variant="caption"
                  tone="secondary"
                  accessibilityElementsHidden={!latencyUnavailable}
                  importantForAccessibility={latencyUnavailable ? undefined : 'no-hide-descendants'}
                >
                  {latencyUnavailable
                    ? 'OpenRouter only reports latency for windows of 31 days or less, so it is not fetched over 90 days.'
                    : def.explain}
                </Text>
                {def.aggregate !== 'mean' &&
                series.trimmedPartialBucket &&
                series.trimmedBucketValue !== 0 ? (
                  <Text variant="caption" tone="tertiary">
                    {displayedRange.granularity === 'week'
                      ? 'Incl. current week to date — chart shows completed weeks.'
                      : displayedRange.granularity === 'hour'
                        ? 'Incl. current hour — chart shows completed hours.'
                        : 'Incl. current partial period — chart shows completed periods.'}
                  </Text>
                ) : null}
                {metric === 'latency' &&
                latencyMean === null &&
                !latencyUnavailable &&
                series.hasValue ? (
                  <Text variant="caption" tone="tertiary">
                    No request counts reported, so a weighted average cannot be computed.
                  </Text>
                ) : null}
              </>
            )}
            <PreviousWindowNote visible={switching} />
          </View>

          <Segmented
            options={METRIC_OPTIONS}
            value={metric}
            onChange={setMetric}
            accessibilityLabel="Metric"
          />

          {/* While a range switch is in flight the previous window's rows stay
          on screen. Only the chart's own fills are muted (via its `color`
          below) — never the text around it, whose contrast an opacity
          crush would take under 3:1 — and the range switch is announced via
          `announce()` (a container `busy` state is never exposed by AT).
          The hero and each breakdown say "Showing previous window" in
          words, which is the honest signal. */}
          <View ref={chartSectionRef}>
            <Surface level="base" padding={theme.spacing.lg}>
              {/* Order matters, and it used to be wrong in a way that could not be
            seen on a working connection: `series.hasValue` is `false` while the
            query is still in flight, so the "this account reported nothing"
            panel sat *ahead* of both the skeleton and the error and pre-empted
            them. A first load therefore announced a measurement nobody had
            made yet, and a failed request announced it permanently. Loading and
            failure are facts about the *request*; "nothing was recorded" is a
            fact about a *successful* one, and only the third branch may say it. */}
              {latencyUnavailable ? (
                <EmptyState
                  compact
                  title="Not available over 90 days"
                  body="OpenRouter exposes latency only for windows of 31 days or less. Switch to 30D or 7D to see how long requests take."
                />
              ) : seriesQuery.isPending ? (
                isOfflinePending(seriesQuery.isPending, seriesQuery.fetchStatus, online) ? (
                  <ErrorState
                    compact
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    onRetry={() => void seriesQuery.refetch()}
                    busy={false}
                  />
                ) : (
                  <SkeletonChart height={190} accessibilityLabel="Loading spend over time" />
                )
              ) : seriesQuery.data === undefined ? (
                seriesQuery.error ? (
                  <ErrorState
                    compact
                    error={toApiError(seriesQuery.error)}
                    onRetry={() => void seriesQuery.refetch()}
                    busy={seriesQuery.isFetching}
                  />
                ) : null
              ) : seriesQuery.isPlaceholderData && !series.hasValue && metricColumn.length > 0 ? (
                // Placeholder rows carry the previous column name while meta
                // renegotiates metrics: a skeleton, not a settled "no data" claim.
                <SkeletonChart height={190} accessibilityLabel="Loading spend over time" />
              ) : metricColumn.length === 0 || !series.hasValue ? (
                <EmptyState
                  compact
                  icon="usage"
                  title={`No ${def.label.toLowerCase()} data in this range`}
                  body={
                    metricColumn.length === 0
                      ? 'This account does not report this metric, so there is nothing to plot. The other metrics are unaffected.'
                      : `This account reported no ${def.label.toLowerCase()} in this range. That is a measurement, not a zero.`
                  }
                />
              ) : metric === 'spend' && seriesSummary.spendFree && columns.requests.length > 0 ? (
                <EmptyState
                  compact
                  icon="usage"
                  title="All requests free in this window"
                  body="Spend is legitimately $0 — every request in this range was free. Switch to Requests to see the traffic."
                  action={
                    <Button
                      label="Show requests"
                      variant="secondary"
                      size="sm"
                      onPress={() => {
                        remedyFocusPendingRef.current = true;
                        setMetric('requests');
                      }}
                    />
                  }
                />
              ) : !hasData ? (
                <EmptyState
                  compact
                  icon="usage"
                  title={def.empty}
                  body="OpenRouter answered for this range and recorded nothing. That is a measurement, not a failed load — widen the range, or send a request through OpenRouter."
                  action={
                    nextWiderRange ? (
                      <Button
                        label="View wider range"
                        variant="secondary"
                        size="sm"
                        onPress={() => setRange(nextWiderRange)}
                      />
                    ) : undefined
                  }
                />
              ) : (
                <TimeSeriesChart
                  timestamps={chartTimestamps}
                  values={chartValues}
                  granularity={displayedRange.granularity}
                  valueKind={metric === 'spend' ? 'money' : 'count'}
                  formatValue={def.format}
                  formatTick={metric === 'latency' ? formatLatencyTick : undefined}
                  color={switching ? theme.colors.textTertiary : undefined}
                  accessibilityLabel={chartA11y}
                  metricLabel={def.label}
                />
              )}

              {chartReady ? (
                <Text
                  variant="caption"
                  tone="tertiary"
                  style={{ marginTop: theme.spacing.md }}
                  accessibilityLabel={`${describeShape(series)}, ${trendWord(trendDirection(series))}, peak ${def.format(peak?.v ?? series.peak)}${
                    peak
                      ? ` on ${displayedRange.granularity === 'hour' ? formatTimestamp(new Date(peak.t)) : displayedRange.granularity === 'week' ? `week of ${formatBucketLabel(new Date(peak.t), 'day')}` : formatBucketLabel(new Date(peak.t), displayedRange.granularity)}`
                      : ''
                  }`}
                >
                  {[
                    describeShape(series),
                    trendWord(trendDirection(series)),
                    peak
                      ? `peak ${def.format(peak.v)} ${displayedRange.granularity === 'hour' ? formatTimestamp(new Date(peak.t)) : displayedRange.granularity === 'week' ? `week of ${formatBucketLabel(new Date(peak.t), 'day')}` : formatBucketLabel(new Date(peak.t), displayedRange.granularity)}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              ) : null}
            </Surface>
          </View>

          {isWeeklyRange ? (
            <Notice
              tone="info"
              level="sunken"
              title="One point per week"
              body="A 90-day window shows a single point per week, so one large request can look like a trend. Switch to 30D to see each day."
            />
          ) : null}

          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title={donutSectionTitle}
                scope={modelQuery.isPlaceholderData ? 'Previous window' : timeRange.shortLabel}
              />
              {columns.spend.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                />
              ) : modelQuery.isPending ? (
                isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online) ? (
                  <ErrorState
                    compact
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    onRetry={() => void modelQuery.refetch()}
                    busy={false}
                  />
                ) : (
                  <View style={styles.donutSkeleton}>
                    <SkeletonPulse
                      style={{ gap: theme.spacing.lg, alignItems: 'center' }}
                      accessibilityLabel="Loading spend split"
                    >
                      <Skeleton width={168} height={168} radius={theme.radius.lg} />
                      <Skeleton width={260} height={13} />
                      <Skeleton width={240} height={13} />
                      <Skeleton width={260} height={13} />
                      <Skeleton width={220} height={13} />
                      <Skeleton width={260} height={13} />
                      <Skeleton width={200} height={13} />
                    </SkeletonPulse>
                  </View>
                )
              ) : modelQuery.data === undefined ? (
                modelQuery.error ? (
                  <ErrorState
                    compact
                    error={toApiError(modelQuery.error)}
                    onRetry={() => void modelQuery.refetch()}
                    busy={modelQuery.isFetching}
                  />
                ) : null
              ) : modelItems.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="Once this account bills a request, the donut divides the spend by model."
                />
              ) : modelPositiveTotal <= 0 ? (
                <Text variant="caption" tone="secondary">
                  {modelItems.every((i) => i.value === 0)
                    ? 'All usage free in this window — no spend to split by model.'
                    : 'No positive spend to split by model — negative values are excluded from the ring.'}
                </Text>
              ) : (
                <View style={styles.donut}>
                  <DonutChart
                    items={modelItems}
                    colors={theme.series}
                    size={168}
                    maxSlices={6}
                    centerLabel={modelQuery.data?.truncated ? 'partial total' : 'total'}
                    formatValue={formatMoney}
                    legend
                    onPressItem={openModelByKey}
                    accessibilityHint="Opens the model detail page"
                  />
                </View>
              )}
              {modelHasNegatives && modelPositiveTotal > 0 ? (
                <Text variant="caption" tone="tertiary">
                  Negative values are excluded from the ring and centre total.
                </Text>
              ) : null}
              {modelQuery.data?.truncated ? <ModelTruncationNote /> : null}
            </View>
          </Section>

          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title={modelSectionTitle}
                scope={modelQuery.isPlaceholderData ? 'Previous window' : timeRange.shortLabel}
              />
              {modelAllZero ? (
                <Text variant="caption" tone="tertiary">
                  {`All $0 · ranked by ${modelDisplay.metric ?? 'tokens'}`}
                </Text>
              ) : null}
              {columns.spend.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                />
              ) : modelQuery.isPending ? (
                isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online) ? null : (
                  <SkeletonBars rows={4} accessibilityLabel="Loading top models" />
                )
              ) : modelQuery.data ===
                undefined ? null : modelBars // Donut owns the model read's failure (#46).
                .length === 0 ? (
                <EmptyState
                  compact
                  title="Nothing to rank"
                  body="No model recorded spend in this range."
                />
              ) : (
                <RankedBars
                  items={modelDisplay.items}
                  maxRows={BAR_LIMIT + 1}
                  accessibilityLabel={modelSectionTitle}
                  accessibilityHint="Opens the model detail page"
                  formatValue={modelFormatValue}
                  formatDetail={modelFormatDetail}
                  leading={modelLeading}
                  onPressItem={openModel}
                  isItemPressable={isModelPressable}
                />
              )}
            </View>
          </Section>

          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title={providerSectionTitle}
                scope={providerQuery.isPlaceholderData ? 'Previous window' : timeRange.shortLabel}
              />
              {providerAllZero ? (
                <Text variant="caption" tone="tertiary">
                  {`All $0 · ranked by ${providerDisplay.metric ?? 'tokens'}`}
                </Text>
              ) : null}
              {within31Days ? (
                columns.spend.length === 0 ? (
                  <EmptyState
                    compact
                    title="No spend to split"
                    body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                  />
                ) : providerQuery.isPending ? (
                  isOfflinePending(providerQuery.isPending, providerQuery.fetchStatus, online) ? (
                    <ErrorState
                      compact
                      error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                      onRetry={() => void providerQuery.refetch()}
                      busy={false}
                    />
                  ) : (
                    <SkeletonBars rows={4} accessibilityLabel="Loading providers" />
                  )
                ) : providerQuery.data === undefined ? (
                  providerQuery.error ? (
                    <ErrorState
                      compact
                      error={toApiError(providerQuery.error)}
                      onRetry={() => void providerQuery.refetch()}
                      busy={providerQuery.isFetching}
                    />
                  ) : null
                ) : providerBars.length === 0 ? (
                  <EmptyState
                    compact
                    title="No provider split"
                    body="OpenRouter only breaks down by provider in shorter windows. If nothing appears here, no provider recorded spend in this range."
                  />
                ) : (
                  <RankedBars
                    items={providerDisplay.items}
                    maxRows={BAR_LIMIT + 1}
                    accessibilityLabel={providerSectionTitle}
                    formatValue={providerFormatValue}
                    formatDetail={providerFormatDetail}
                  />
                )
              ) : (
                <EmptyState
                  compact
                  title="Not available over 90 days"
                  body="OpenRouter exposes the provider dimension only for windows of 31 days or less. Switch to 30D or 7D to see which providers served your requests."
                />
              )}
            </View>
          </Section>

          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title={keySectionTitle}
                scope={keyQuery.isPlaceholderData ? 'Previous window' : timeRange.shortLabel}
              />
              {keyAllZero ? (
                <Text variant="caption" tone="tertiary">
                  All $0 · ranked by requests
                </Text>
              ) : null}
              {columns.spend.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                />
              ) : keyQuery.isPending ? (
                isOfflinePending(keyQuery.isPending, keyQuery.fetchStatus, online) ? (
                  <ErrorState
                    compact
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    onRetry={() => void keyQuery.refetch()}
                    busy={false}
                  />
                ) : (
                  <SkeletonBars rows={4} accessibilityLabel="Loading top keys" />
                )
              ) : keyQuery.data === undefined ? (
                keyQuery.error ? (
                  <ErrorState
                    compact
                    error={toApiError(keyQuery.error)}
                    onRetry={() => void keyQuery.refetch()}
                    busy={keyQuery.isFetching}
                  />
                ) : null
              ) : keyBars.length === 0 ? (
                <EmptyState
                  compact
                  title="No per-key spend"
                  body="This window has no billable requests to attribute to a key."
                />
              ) : (
                <>
                  <RankedBars
                    items={keyDisplay.items}
                    maxRows={BAR_LIMIT + 1}
                    accessibilityLabel={keySectionTitle}
                    formatValue={keyFormatValue}
                    formatDetail={keyFormatDetail}
                  />
                  <Text variant="caption" tone="tertiary">
                    Shown by the label OpenRouter reports for analytics (masked when it is a raw
                    id); names may differ from the Keys tab.
                  </Text>
                </>
              )}
            </View>
          </Section>

          {/* Below the breakdowns, and only once the series has actually
          answered: while it is loading, failed or empty there is no per-
          request shape to describe, and a card of dashes with readings
          about requests that may not have been counted yet is a claim
          about a measurement nobody has made. */}
          {seriesQuery.data !== undefined && !seriesSummary.isEmpty ? (
            <InsightCard summary={seriesSummary} busy={switching} />
          ) : null}
        </>
      )}
    </Screen>
  );
}

/* ------------------------------------------------------------ components -- */

interface Insight {
  label: string;
  value: string;
  reading: string;
}

/**
 * Cost per request, tokens per request and the reasoning share, each with the
 * sentence that says what the number *means*. A bare ratio on a spend screen is
 * trivia; the ratio plus its reading is a decision.
 */
function InsightCard({
  summary,
  busy = false,
}: {
  summary: ReturnType<typeof summarizeRows>;
  busy?: boolean;
}) {
  const theme = useTheme();

  const insights: Insight[] = [
    {
      label: 'Cost per request',
      value: formatMoney(summary.costPerRequest),
      reading:
        summary.costPerRequest === null
          ? summary.requestsReported
            ? 'No requests in this range, so there is no average to divide.'
            : 'No request count was reported for this range, so there is no average to divide.'
          : summary.costPerRequest < 0
            ? 'Net credit in this window — refunds outweigh charges.'
            : summary.costPerRequest === 0
              ? 'Free in this window.'
              : summary.costPerRequest < 0.005
                ? 'Each request costs a fraction of a cent. Batching many calls into one is where the savings are.'
                : 'This is what one request costs on average across every model in the range.',
    },
    {
      label: 'Tokens per request',
      value: summary.tokensPerRequest === null ? '—' : formatTokens(summary.tokensPerRequest),
      reading:
        summary.tokensPerRequest === null
          ? summary.requestsReported
            ? 'No requests in this range.'
            : 'No request count was reported for this range.'
          : 'Prompt and completion tokens combined, averaged per request. Long prompts and long answers are what move it.',
    },
    {
      label: 'Reasoning share',
      value: formatPercent(summary.reasoningShare),
      reading:
        summary.reasoningShare === null
          ? summary.completionTokens === 0
            ? 'No completion tokens, so there is no reasoning to divide out.'
            : 'Reasoning tokens were not reported for this range.'
          : summary.reasoningShare > 0.5
            ? 'Most completion tokens were spent thinking. Reasoning tokens are already inside the completion count, so this is not extra spend added on top.'
            : 'Share of completion tokens spent thinking before answering. Reasoning tokens are already counted inside completion tokens, so this is a slice, not an addition.',
    },
  ];

  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <SectionHeader title="Per-request shape" />
      <PreviousWindowNote visible={busy} />
      {insights.map((insight) => (
        <View key={insight.label} style={{ marginTop: theme.spacing.md }}>
          <View style={styles.insightHeader}>
            <Text variant="caption" tone="secondary">
              {insight.label}
            </Text>
            <Text variant="title3" tabular>
              {insight.value}
            </Text>
          </View>
          <Text variant="micro" tone="tertiary" style={{ marginTop: 4, lineHeight: 16 }}>
            {insight.reading}
          </Text>
        </View>
      ))}
    </Surface>
  );
}

/**
 * The donut's local truncation honesty cue (the Overview `TruncationNote`
 * pattern): when the model query was capped, the centre figure is a sum of
 * the returned models only, so it is labelled a partial total there and the
 * exclusion is restated here, beside the donut — not left to a notice at
 * the top of the screen that has already scrolled away.
 */
function ModelTruncationNote() {
  return (
    <View style={styles.noteRow}>
      <Chip label="Partial total" tone="warning" />
      <Text variant="micro" tone="tertiary" style={styles.noteText}>
        OpenRouter capped this breakdown, so the centre figure excludes smaller models.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  /** Requests/tokens promoted beside a demoted zero-spend hero. */
  promotedRow: { flexDirection: 'row', gap: 32, marginTop: 8 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 12 },
  noteText: { flex: 1 },
  /** Keeps the folded "N more" label aligned with logo-led model rows. */
  logoSpacer: { width: MODEL_LOGO_SIZE, height: MODEL_LOGO_SIZE },
  donut: { alignItems: 'center', paddingVertical: 4 },
  donutSkeleton: { alignItems: 'center' },
  insightHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
});
