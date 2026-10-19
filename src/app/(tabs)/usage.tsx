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
import React, { useCallback, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { DonutChart, RankedBars, TimeSeriesChart } from '../../components/charts';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ManagementGate } from '../../components/ManagementGate';
import {
  Button,
  EmptyState,
  ErrorState,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  Skeleton,
  SkeletonChart,
  SkeletonList,
  Surface,
  Text,
} from '../../components/ui';

import { Icon } from '../../components/ui/Icon';
import { toApiError } from '../../lib/api/errors';
import { adaptRows, DIMENSIONS, readNumberOrZero, readString } from '../../lib/analytics/rows';
import {
  buildRanked,
  buildTimeSeries,
  describeShape,
  peakPoint,
  type RankedItem,
  trendDirection,
} from '../../lib/analytics/series';
import { summarizeRows } from '../../lib/analytics/summary';
import {
  buildTimeRange,
  formatBucketLabel,
  formatLastUpdated,
  RANGE_OPTIONS,
  type RangeKey,
} from '../../lib/format/dates';
import {
  formatDuration,
  formatInteger,
  formatMoney,
  formatPercent,
  formatTokens,
} from '../../lib/format/numbers';
import { useAnalytics, useAnalyticsMeta } from '../../hooks/queries';
import { useTabWarm } from '../../hooks/useTabWarm';
import { useCan, useCredentialTier, useIsConnected } from '../../state/credential';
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
    explain: 'Every request OpenRouter routed and billed for this account.',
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
      'Average time to a result, weighted by how many requests each bucket held. An average, not a total.',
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

function trendWord(direction: 'up' | 'down' | 'flat'): string {
  return direction === 'up' ? 'Trending up' : direction === 'down' ? 'Trending down' : 'Level';
}

function plural(word: string, count: number): string {
  return `${word}${count === 1 ? '' : 's'}`;
}

/* ---------------------------------------------------------------- screen -- */

export default function UsageScreen() {
  const theme = useTheme();
  const router = useRouter();

  const tier = useCredentialTier();
  const connected = useIsConnected();
  const canQuery = useCan('analytics.query');
  // Blurred at launch, so its five requests wait for the Overview's; see
  // `useTabWarm`. Only the *requests* wait: the gate below still renders
  // from the capability alone, so a tab opened early shows its skeletons and
  // never a wrong state.
  const warm = useTabWarm();
  const queriesEnabled = canQuery && connected && warm;

  const [range, setRange] = useState<RangeKey>('30d');
  const [metric, setMetric] = useState<MetricKey>('spend');
  const [refreshing, setRefreshing] = useState(false);

  // Frozen per range selection rather than recomputed per render, so the
  // zero-filled buckets in `buildTimeSeries` line up with the window the query
  // actually asked for.
  const timeRange = useMemo(() => buildTimeRange(range), [range]);

  const within31Days = timeRange.end.getTime() - timeRange.start.getTime() <= LONG_RANGE_CAP_MS;
  const isWeeklyRange = timeRange.granularity === 'week';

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
  // refetch. One frozen object, used by both, is the fix.
  const seriesQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: seriesMetrics,
    enabled: queriesEnabled,
    limit: 2000,
  });

  const modelQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [columns.spend, columns.requests, columns.tokens],
    dimensions: [DIMENSIONS.model],
    orderBy: columns.spend ? { field: columns.spend, direction: 'desc' } : undefined,
    // A ranking, not a series: without a granularity the engine returns one row
    // per model across the whole window. With one, `limit: 200` is a cap on
    // (bucket × model) pairs, so a busy account's period total silently
    // excluded every model that lost a bucket — and the donut's centre figure
    // is the sum of those rows.
    granular: false,
    enabled: queriesEnabled && columns.spend.length > 0,
    limit: 200,
  });

  const providerQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [columns.spend, columns.requests],
    dimensions: [DIMENSIONS.provider],
    orderBy: columns.spend ? { field: columns.spend, direction: 'desc' } : undefined,
    granular: false,
    enabled: queriesEnabled && within31Days && columns.spend.length > 0,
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
    enabled: queriesEnabled && columns.spend.length > 0,
    limit: 100,
  });

  const refresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([
      seriesQuery.refetch(),
      modelQuery.refetch(),
      providerQuery.refetch(),
      keyQuery.refetch(),
    ]).finally(() => setRefreshing(false));
  }, [seriesQuery, modelQuery, providerQuery, keyQuery]);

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
        range: timeRange,
        // Only a *rate* metric needs weighting; for a total the weight would
        // be 1 anyway, and this keeps the additive path untouched.
        weightColumn:
          def.aggregate === 'mean' && columns.requests.length > 0 ? columns.requests : undefined,
      }),
    [seriesRows, metricColumn, timeRange, def.aggregate, columns.requests]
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
  // whose centre figure excludes the rest — which is why `truncatedSections`
  // above is rendered above the whole screen rather than being a footnote,
  // and why the centre label says "Six models and everything else" rather
  // than claiming to be the period total.
  const modelItems = useMemo(
    () =>
      buildRanked(modelRows, {
        dimension: DIMENSIONS.model,
        valueColumn: columns.spend,
        collapseRest: false,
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
      }),
    [modelRows, columns.spend]
  );
  const modelTokens = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of modelRows) {
      const key = readString(row, DIMENSIONS.model) ?? 'unknown';
      map.set(key, (map.get(key) ?? 0) + readNumberOrZero(row, columns.tokens));
    }
    return map;
  }, [modelRows, columns.tokens]);

  const modelTotal = useMemo(
    () => modelItems.reduce((sum, item) => sum + item.value, 0),
    [modelItems]
  );

  const providerBars = useMemo(
    () =>
      buildRanked(providerRows, {
        dimension: DIMENSIONS.provider,
        valueColumn: columns.spend,
        limit: BAR_LIMIT,
        collapseRest: true,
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
      }),
    [keyRows, columns.spend]
  );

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
    const failed = [seriesQuery, modelQuery, providerQuery, keyQuery].find(
      (query) => query.error !== null && query.data !== undefined
    );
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
  const headlineValue = def.aggregate === 'mean' ? latencyMean : series.total;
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
  const hasData = series.peak > 0;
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
  const unit = bucketWord(timeRange.granularity);
  const peak = peakPoint(series);

  const chartA11y = useMemo(() => {
    if (latencyUnavailable) return 'Latency is not available over 90 days';
    if (metricColumn.length === 0 || !series.hasValue)
      return `This account does not report a ${def.label.toLowerCase()} metric`;
    if (series.points.length === 0)
      return `No ${def.label.toLowerCase()} data in the ${timeRange.label.toLowerCase()}`;
    if (!hasData)
      return `No ${def.label.toLowerCase()} recorded in the ${timeRange.label.toLowerCase()}`;
    const aggregate = def.aggregate === 'mean' ? 'mean' : 'total';
    return [
      `${def.label} across ${series.points.length} ${plural(unit, series.points.length)}`,
      `${aggregate} ${headline}`,
      `peak ${def.format(series.peak)}`,
      describeShape(series),
    ].join(', ');
  }, [metricColumn, def, series, timeRange.label, hasData, headline, unit, latencyUnavailable]);

  const openModel = useCallback(
    (item: RankedItem) => {
      // The "N more" bucket and OpenRouter's `unknown` are not model ids.
      if (item.key === '__other__' || !item.key.includes('/')) return;
      router.push({ pathname: '/model/[id]', params: { id: item.key } });
    },
    [router]
  );

  /* ------------------------------------------------------------- render -- */

  if (!connected) {
    return (
      <Screen testID="usage-screen">
        <EmptyState
          title="No account connected"
          body="Usage analytics are read against an OpenRouter credential. Connect a key to see spend, requests and tokens."
          action={<Button label="Connect a key" block onPress={() => router.push('/connect')} />}
        />
      </Screen>
    );
  }

  if (!canQuery) {
    return (
      <Screen testID="usage-screen">
        <ManagementGate capability="analytics.query" />
      </Screen>
    );
  }

  return (
    <Screen testID="usage-screen" onRefresh={refresh} refreshing={refreshing}>
      <Segmented
        options={RANGE_SEGMENTS}
        value={range}
        onChange={setRange}
        accessibilityLabel="Time range"
      />

      {/* §6.9: a failed re-read never replaces the data, so it has to be said
          once, here, above the content it applies to. */}
      <FreshnessNote timestamp={freshness} suffix={` · ${timeRange.label}`} error={staleError} />

      {truncatedSections.length > 0 ? (
        <Notice
          title="Results were capped"
          body={`OpenRouter returned a partial result set for ${truncatedSections.join(', ')}. Every total above and below excludes whatever was cut off, so they understate real usage. Shorten the range or split it to get a complete answer.`}
        />
      ) : null}

      <View style={{ gap: theme.spacing.xs }}>
        <Text variant="overline" tone="tertiary">
          {`${def.label} · ${timeRange.label}`}
        </Text>
        <Text variant="display" accessibilityLabel={`${def.label}: ${headline}, ${def.explain}`}>
          {headline}
        </Text>
        <Text variant="caption" tone="secondary">
          {latencyUnavailable
            ? 'OpenRouter only reports latency for windows of 31 days or less, so it is not fetched over 90 days.'
            : def.explain}
        </Text>
        <Text variant="caption" tone="tertiary">
          {`${formatLastUpdated(seriesQuery.dataUpdatedAt)} · ${unit} buckets · ${
            def.aggregate === 'mean'
              ? latencyMean !== null
                ? 'mean across every request'
                : 'no request counts reported, so a weighted mean cannot be computed'
              : 'total across buckets'
          }`}
        </Text>
      </View>

      <Segmented
        options={METRIC_OPTIONS}
        value={metric}
        onChange={setMetric}
        accessibilityLabel="Metric"
      />

      <Surface level="base" padding={theme.spacing.lg} style={switching ? styles.switching : null}>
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
          <SkeletonChart height={200} />
        ) : seriesQuery.data === undefined ? (
          seriesQuery.error ? (
            <ErrorState
              compact
              error={toApiError(seriesQuery.error)}
              onRetry={() => void seriesQuery.refetch()}
            />
          ) : null
        ) : metricColumn.length === 0 || !series.hasValue ? (
          <EmptyState
            compact
            title={`No ${def.label.toLowerCase()} data in this range`}
            body={
              metricColumn.length === 0
                ? "This account's analytics metadata does not list the metric this chart reads, so there is nothing to plot. The other metrics are unaffected."
                : `This account reported no ${def.label.toLowerCase()} in this range. That is a measurement, not a zero.`
            }
          />
        ) : !hasData ? (
          <EmptyState
            compact
            title={def.empty}
            body="OpenRouter answered for this range and recorded nothing in the column this metric reads. That is a measurement, not a failed load — widen the range, or send a request through OpenRouter."
          />
        ) : (
          <TimeSeriesChart
            timestamps={chartTimestamps}
            values={chartValues}
            granularity={timeRange.granularity}
            valueKind={metric === 'spend' ? 'money' : 'count'}
            formatValue={def.format}
            accessibilityLabel={chartA11y}
            height={200}
          />
        )}

        {chartReady ? (
          <Text
            variant="caption"
            tone="tertiary"
            style={{ marginTop: theme.spacing.md }}
            accessibilityLabel={`${describeShape(series)}, ${trendWord(trendDirection(series))}, peak ${def.format(series.peak)}${
              peak ? ` on ${formatBucketLabel(new Date(peak.t), timeRange.granularity)}` : ''
            }`}
          >
            {[
              describeShape(series),
              trendWord(trendDirection(series)),
              peak
                ? `peak ${def.format(peak.v)} ${formatBucketLabel(new Date(peak.t), timeRange.granularity)}`
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        ) : null}
      </Surface>

      {isWeeklyRange ? (
        <Notice
          tone="neutral"
          title="Coarser buckets"
          body="A 90-day window is bucketed by week, not by day. Each point is a whole week, so a single large request can look like a trend. Switch to 30D for daily detail."
        />
      ) : null}

      <InsightCard summary={seriesSummary} />

      <Section>
        <SectionHeader title="Cost share by model" />
        {modelQuery.isLoading ? (
          <View style={styles.donutSkeleton}>
            <Skeleton width={168} height={168} radius={theme.radius.lg} />
          </View>
        ) : modelQuery.data === undefined ? (
          modelQuery.error ? (
            <ErrorState
              compact
              error={toApiError(modelQuery.error)}
              onRetry={() => void modelQuery.refetch()}
            />
          ) : null
        ) : modelItems.length === 0 ? (
          <EmptyState
            compact
            title="No spend to split"
            body="Once this account bills a request, the donut divides the spend by model."
          />
        ) : (
          <>
            <View style={styles.donut}>
              <DonutChart
                items={modelItems}
                colors={theme.series}
                size={168}
                maxSlices={6}
                centerValue={formatMoney(modelTotal, { compact: true })}
                centerLabel={timeRange.shortLabel}
                formatValue={(v) => formatMoney(v)}
              />
            </View>
            <Text variant="caption" tone="tertiary" center>
              {`Six models and everything else, across ${timeRange.label.toLowerCase()}. Exact figures are in the breakdown below.`}
            </Text>
          </>
        )}
      </Section>

      <Section>
        <SectionHeader
          title="Spend by model"
          action={
            <Text variant="micro" tone="tertiary" tabular>
              {timeRange.shortLabel}
            </Text>
          }
        />
        {modelQuery.isLoading ? (
          <SkeletonList rows={4} />
        ) : modelQuery.data === undefined ? (
          modelQuery.error ? (
            <ErrorState
              compact
              error={toApiError(modelQuery.error)}
              onRetry={() => void modelQuery.refetch()}
            />
          ) : null
        ) : modelBars.length === 0 ? (
          <EmptyState
            compact
            title="Nothing to rank"
            body="No model recorded spend in this range."
          />
        ) : (
          <RankedBars
            items={modelBars}
            maxRows={BAR_LIMIT + 1}
            accessibilityLabel="Spend by model"
            color={theme.colors.accent}
            formatValue={(v) => formatMoney(v)}
            formatDetail={(item) => {
              const tokens = modelTokens.get(item.key) ?? 0;
              const share = formatPercent(item.share, { decimals: 0 });
              return item.key === '__other__'
                ? share
                : tokens > 0
                  ? `${share} · ${formatTokens(tokens)} tok`
                  : share;
            }}
            onPressItem={openModel}
          />
        )}
      </Section>

      <Section>
        <SectionHeader
          title="Spend by provider"
          action={
            <Text variant="micro" tone="tertiary" tabular>
              {timeRange.shortLabel}
            </Text>
          }
        />
        {within31Days ? (
          providerQuery.isLoading ? (
            <SkeletonList rows={4} />
          ) : providerQuery.data === undefined ? (
            providerQuery.error ? (
              <ErrorState
                compact
                error={toApiError(providerQuery.error)}
                onRetry={() => void providerQuery.refetch()}
              />
            ) : null
          ) : providerBars.length === 0 ? (
            <EmptyState
              compact
              title="No provider split"
              body="OpenRouter reports provider as a per-generation dimension. If nothing appears here, no provider recorded spend in this range."
            />
          ) : (
            <RankedBars
              items={providerBars}
              maxRows={BAR_LIMIT + 1}
              accessibilityLabel="Spend by provider"
              colors={theme.series}
              formatValue={(v) => formatMoney(v)}
              formatDetail={(item) => formatPercent(item.share, { decimals: 0 })}
            />
          )
        ) : (
          <EmptyState
            compact
            title="Not available over 90 days"
            body="OpenRouter exposes the provider dimension only for windows of 31 days or less. Switch to 30D or 7D to see which providers served your requests."
          />
        )}
      </Section>

      <Section>
        <SectionHeader
          title="Spend by API key"
          action={
            <Text variant="micro" tone="tertiary" tabular>
              {timeRange.shortLabel}
            </Text>
          }
        />
        {keyQuery.isLoading ? (
          <SkeletonList rows={4} />
        ) : keyQuery.data === undefined ? (
          keyQuery.error ? (
            <ErrorState
              compact
              error={toApiError(keyQuery.error)}
              onRetry={() => void keyQuery.refetch()}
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
              items={keyBars}
              maxRows={BAR_LIMIT + 1}
              accessibilityLabel="Spend by API key"
              color={theme.colors.info}
              formatValue={(v) => formatMoney(v)}
              formatDetail={(item) =>
                item.requestCount > 0
                  ? `${formatPercent(item.share, { decimals: 0 })} · ${formatInteger(item.requestCount)} req`
                  : formatPercent(item.share, { decimals: 0 })
              }
            />
            <Text variant="caption" tone="tertiary">
              Keys are identified by their analytics id, not by the name shown in the Keys tab.
            </Text>
          </>
        )}
      </Section>
    </Screen>
  );
}

/* ------------------------------------------------------------ components -- */

/**
 * The one thing on this screen that must never be missed. `metadata.truncated`
 * means the numbers on this screen are a subset of the real ones, which is a
 * materially different statement from "this is what you spent".
 */
function Notice({
  title,
  body,
  tone = 'warning',
}: {
  title: string;
  body: string;
  tone?: 'warning' | 'neutral';
}) {
  const theme = useTheme();
  const color = tone === 'warning' ? theme.colors.warning : theme.colors.info;
  return (
    <Surface
      level="sunken"
      padding={theme.spacing.lg}
      bordered
      style={{ borderColor: tone === 'warning' ? color : theme.colors.border }}
      accessibilityRole="alert"
    >
      <View style={styles.noticeHeader}>
        <Icon name={tone === 'warning' ? 'warning' : 'info'} size={16} color={color} />
        <Text variant="overline" style={{ color }}>
          {title}
        </Text>
      </View>
      <Text variant="callout" tone="secondary" style={{ marginTop: 6 }}>
        {body}
      </Text>
    </Surface>
  );
}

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
function InsightCard({ summary }: { summary: ReturnType<typeof summarizeRows> }) {
  const theme = useTheme();

  const insights: Insight[] = [
    {
      label: 'Cost per request',
      value: formatMoney(summary.costPerRequest),
      reading:
        summary.costPerRequest === null
          ? 'No requests in this range, so there is no average to divide.'
          : summary.costPerRequest < 0.005
            ? 'Each request costs a fraction of a cent. Batching many calls into one is where the savings are.'
            : 'This is what one request costs on average across every model in the range.',
    },
    {
      label: 'Tokens per request',
      value: summary.tokensPerRequest === null ? '—' : formatTokens(summary.tokensPerRequest),
      reading:
        summary.tokensPerRequest === null
          ? 'No requests in this range.'
          : 'Prompt and completion tokens combined, averaged per request. Long prompts and long answers are what move it.',
    },
    {
      label: 'Reasoning share',
      value: formatPercent(summary.reasoningShare),
      reading:
        summary.reasoningShare === null
          ? 'No completion tokens, so there is no reasoning to divide out.'
          : summary.reasoningShare > 0.5
            ? 'Most completion tokens were spent thinking. Reasoning tokens are already inside the completion count, so this is not extra spend added on top.'
            : 'Share of completion tokens spent thinking before answering. Reasoning tokens are already counted inside completion tokens, so this is a slice, not an addition.',
    },
  ];

  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <SectionHeader title="Per-request shape" />
      {insights.map((insight) => (
        <View key={insight.label} style={{ marginTop: theme.spacing.md }}>
          <View style={styles.insightHeader}>
            <Text variant="caption" tone="secondary">
              {insight.label}
            </Text>
            <Text variant="captionStrong" tabular>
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

const styles = StyleSheet.create({
  /** The previous window's chart, while the selected one loads. */
  switching: { opacity: 0.55 },
  donut: { alignItems: 'center', paddingVertical: 4 },
  donutSkeleton: { alignItems: 'center' },
  noticeHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  insightHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
});
