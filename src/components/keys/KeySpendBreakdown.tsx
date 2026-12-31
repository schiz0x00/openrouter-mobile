/**
 * "Where it went": one key's spend over time and its top models.
 *
 * Every figure here must belong to this key. OpenRouter runs a query whose
 * filter it could not resolve and only says so in `warnings`, so a warning
 * on either response withholds both halves. The parent must give this
 * component a React `key` per credential epoch and key hash: `useAnalytics`
 * keeps the previous query's rows as placeholder data, which across keys
 * would be another key's spend.
 */

import { useRouter } from 'expo-router';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';

import { useAnalytics, useNowBucket } from '../../hooks/queries';
import { useIsOnline } from '../../hooks/useTabWarm';
import {
  adaptRows,
  DIMENSIONS,
  METRICS,
  readIdentifierString,
  readNumber,
} from '../../lib/analytics/rows';
import {
  buildRanked,
  buildTimeSeries,
  describeShape,
  plottableValues,
  type RankedItem,
} from '../../lib/analytics/series';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import { buildTimeRange, RANGE_OPTIONS, type TimeRange } from '../../lib/format/dates';
import { formatInteger, formatMoney } from '../../lib/format/numbers';
import { useCan, useCredentialTier } from '../../state/credential';
import { useTheme } from '../../theme/ThemeProvider';
import { isPressableModelItem } from '../charts/DonutChart';
import { RankedBars } from '../charts/RankedBars';
import { TimeSeriesChart } from '../charts/TimeSeriesChart';
import {
  EmptyState,
  ErrorState,
  PartialNotice,
  Section,
  SectionHeader,
  Segmented,
  SkeletonBars,
  SkeletonChart,
  Surface,
  Text,
} from '../ui';
import { isOfflinePending } from '../ui/States';

type SpendRange = '24h' | '7d' | '30d';

const RANGE_SEGMENTS = RANGE_OPTIONS.filter((option) => option.key !== '90d').map((option) => ({
  value: option.key as SpendRange,
  label: option.shortLabel,
  spokenLabel: `${option.shortLabel} — ${option.label}`,
}));

const SPEND_METRICS = [METRICS.totalUsage, METRICS.requestCount];
const MODEL_LIMIT = 6;
/** `adaptRows` renames `total_usage` onto this. */
const COST_COLUMN = 'cost';
/** Marks a row with no spend figure, to find the buckets such rows fall in. */
const UNREPORTED_COLUMN = 'spend_unreported';
const PARTLY_UNREPORTED = 'Spend was not reported for part of this window.';

function requestsText(count: number): string {
  return count === 1 ? '1 request' : `${formatInteger(count)} requests`;
}

type SpendQuery = ReturnType<typeof useAnalytics>;

/** One request's state for the requested window; placeholder rows never count. */
function readState(query: SpendQuery, online: boolean) {
  const data = query.isPlaceholderData ? undefined : query.data;
  const offline =
    data === undefined &&
    (query.fetchStatus === 'paused' ||
      isOfflinePending(query.isPending, query.fetchStatus, online));
  const error = data === undefined && !offline ? query.error : null;
  // `errorUpdatedAt` keeps a failed half "settled" while its retry runs, so
  // retrying it does not blank the half that loaded.
  const settled = data !== undefined || offline || error !== null || query.errorUpdatedAt > 0;
  return { query, data, offline, error, settled };
}

type ReadState = ReturnType<typeof readState>;

function waitUntil(query: SpendQuery): number | undefined {
  return query.error ? toApiError(query.error).retryAfterUntil : undefined;
}

function retryUnlessWaiting(queries: readonly SpendQuery[]): void {
  for (const query of queries) {
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) continue;
    void query.refetch();
  }
}

/** First-load failure for one or both requests; retries the ones named. */
function LoadError({ states }: { states: readonly ReadState[] }) {
  // Show the failure that can be retried soonest, so one request's wait
  // does not hold back the other.
  const shown = [...states].sort(
    (a, b) => (waitUntil(a.query) ?? 0) - (waitUntil(b.query) ?? 0)
  )[0]!;
  const paused = shown.offline;
  return (
    <ErrorState
      compact
      announceOnMount
      error={
        paused
          ? new ApiError({ kind: 'offline', message: 'You are offline.' })
          : toApiError(shown.error)
      }
      onRetry={
        shown.query.fetchStatus === 'paused'
          ? undefined
          : () => retryUnlessWaiting(states.map((state) => state.query))
      }
      paused={shown.query.fetchStatus === 'paused'}
      busy={states.some((state) => state.query.isFetching)}
      retryAccessibilityLabel="Retry spend breakdown"
    />
  );
}

function Panel({ title, body }: { title: string; body: string }) {
  const theme = useTheme();
  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <EmptyState compact icon="usage" title={title} body={body} />
    </Surface>
  );
}

function SpendChart({ state, timeRange }: { state: ReadState; timeRange: TimeRange }) {
  const theme = useTheme();
  const rows = useMemo(() => adaptRows(state.data?.rows ?? []), [state.data]);
  const series = useMemo(
    () => buildTimeSeries(rows, { valueColumn: COST_COLUMN, range: timeRange }),
    [rows, timeRange]
  );
  const timestamps = useMemo(() => series.points.map((point) => point.t), [series]);
  const unreportedRows = useMemo(
    () => rows.filter((row) => readNumber(row, COST_COLUMN) === null),
    [rows]
  );
  // Any such row makes every sum here a partial one, not a total.
  const partial = unreportedRows.length > 0;
  const values = useMemo(() => {
    const unreported = buildTimeSeries(
      unreportedRows.map((row) => ({ ...row, [UNREPORTED_COLUMN]: 1 })),
      { valueColumn: UNREPORTED_COLUMN, range: timeRange }
    );
    // A bucket with rows but no spend figure is a gap in the line, never $0.
    return plottableValues(series).map((value, index) =>
      series.points[index]?.reported === false && unreported.points[index]?.reported ? null : value
    );
  }, [series, unreportedRows, timeRange]);

  const requestsReported = rows.some((row) => readNumber(row, METRICS.requestCount) !== null);
  const requests = rows.reduce((sum, row) => sum + (readNumber(row, METRICS.requestCount) ?? 0), 0);
  const requestsLine = requestsReported ? requestsText(requests) : 'Requests not reported';
  const truncated = state.data?.truncated === true;
  const truncationNote = truncated ? (
    <Text variant="micro" tone="warning">
      Results were cut off, so these totals may be incomplete.
    </Text>
  ) : null;

  let panel: { title: string; body: string } | null = null;
  if (rows.length === 0) {
    panel = {
      title: 'No spend over time',
      body: 'No spend or requests over time were returned for this window.',
    };
  } else if (!series.hasValue) {
    panel = {
      title: 'Spend was not reported',
      body: `${requestsLine}. OpenRouter returned no spend figure for this key.`,
    };
  } else if (!series.hasNonZero && series.trimmedBucketValue !== 0) {
    panel = {
      title: `Current hour to date shows ${series.trimmedBucketValue < 0 ? 'a credit' : 'spend'}`,
      body: `${formatMoney(series.trimmedBucketValue)} in the current partial hour. ${requestsLine}.${partial ? ` ${PARTLY_UNREPORTED}` : ''}`,
    };
  } else if (!series.hasNonZero && partial) {
    panel = {
      title: 'Spend was not fully reported',
      body: `${requestsLine}. ${PARTLY_UNREPORTED} The reported part is ${formatMoney(series.windowTotal)}.`,
    };
  } else if (!series.hasNonZero) {
    panel = {
      title: 'No spend in this window',
      body: `${requestsLine}, ${formatMoney(series.windowTotal)} spend.`,
    };
  }
  if (panel) {
    return (
      <View style={{ gap: theme.spacing.xs }}>
        <Panel title={panel.title} body={panel.body} />
        {truncationNote}
      </View>
    );
  }

  const total = `${formatMoney(series.windowTotal)} ${partial ? 'reported' : 'total'}`;
  const includesCurrentHour = series.trimmedPartialBucket && series.trimmedBucketValue !== 0;
  return (
    <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.sm }}>
      <TimeSeriesChart
        timestamps={timestamps}
        values={values}
        granularity={series.granularity}
        valueKind="money"
        accessibilityLabel={`Spend over time for this key. ${total}${includesCurrentHour ? ' including the current hour to date' : ''}. ${partial ? PARTLY_UNREPORTED : `${describeShape(series)}.`}`}
      />
      <Text variant="caption" tone="tertiary">
        {`${total} · ${requestsLine}`}
      </Text>
      {partial ? (
        <Text variant="micro" tone="warning">
          {`${PARTLY_UNREPORTED} The total is incomplete.`}
        </Text>
      ) : null}
      {includesCurrentHour ? (
        <Text variant="micro" tone="tertiary">
          Incl. current hour — chart shows completed hours.
        </Text>
      ) : null}
      {truncationNote}
    </Surface>
  );
}

function TopModels({ state }: { state: ReadState }) {
  const theme = useTheme();
  const router = useRouter();
  const rows = useMemo(() => adaptRows(state.data?.rows ?? []), [state.data]);

  const ranking = useMemo(() => {
    const spendReported = new Set<string>();
    const requestsReported = new Set<string>();
    for (const row of rows) {
      const key = readIdentifierString(row, DIMENSIONS.model) ?? 'unknown';
      if (readNumber(row, COST_COLUMN) !== null) spendReported.add(key);
      if (readNumber(row, METRICS.requestCount) !== null) requestsReported.add(key);
    }
    const all = buildRanked(rows, {
      dimension: DIMENSIONS.model,
      valueColumn: COST_COLUMN,
    });
    return {
      // The extra row only detects that there are more models: folding it
      // into an "Other" row would pass one model off as all the rest.
      hasMore: all.length > MODEL_LIMIT,
      // `NaN` draws no bar and formats as a dash, never as $0.
      items: all
        .slice(0, MODEL_LIMIT)
        .map((item) => (spendReported.has(item.key) ? item : { ...item, value: Number.NaN })),
      spendReported,
      requestsReported,
    };
  }, [rows]);

  const formatValue = useCallback(
    (value: number) => (Number.isNaN(value) ? '—' : formatMoney(value)),
    []
  );
  const formatDetail = useCallback(
    (item: RankedItem) => {
      const requests = ranking.requestsReported.has(item.key)
        ? requestsText(item.requestCount)
        : 'Requests not reported';
      return ranking.spendReported.has(item.key) ? requests : `Spend not reported · ${requests}`;
    },
    [ranking]
  );

  const openModelLockRef = useRef(0);
  const openModel = useCallback(
    (item: RankedItem) => {
      if (!isPressableModelItem(item)) return;
      // Double-tap guard: repeats inside 600ms are ignored.
      const now = Date.now();
      if (now - openModelLockRef.current < 600) return;
      openModelLockRef.current = now;
      router.push({ pathname: '/model/[id]', params: { id: item.key } });
    },
    [router]
  );

  if (ranking.items.length === 0) {
    return (
      <Panel
        title="No models recorded"
        body="No spend or requests were recorded for any model in this window."
      />
    );
  }
  const truncated = state.data?.truncated === true;
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text variant="captionStrong" tone="secondary">
        Top models
      </Text>
      <RankedBars
        items={ranking.items}
        formatValue={formatValue}
        formatDetail={formatDetail}
        onPressItem={openModel}
        isItemPressable={isPressableModelItem}
        maxRows={MODEL_LIMIT}
        accessibilityLabel="Top models for this key"
        accessibilityHint="Opens the model detail page"
      />
      {ranking.hasMore ? (
        <Text variant="micro" tone="tertiary">
          {`Only ${MODEL_LIMIT} models are listed. This key used more.`}
        </Text>
      ) : truncated ? (
        <Text variant="micro" tone="warning">
          Results were cut off, so this list may be incomplete.
        </Text>
      ) : null}
    </View>
  );
}

export function KeySpendBreakdown({ keyHash }: { keyHash: string }) {
  const theme = useTheme();
  const tier = useCredentialTier();
  const canAnalytics = useCan('analytics.query');
  const online = useIsOnline();
  const [range, setRange] = useState<SpendRange>('7d');
  const bucket = useNowBucket(range, canAnalytics);
  const timeRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);
  const filters = [{ field: DIMENSIONS.apiKey, operator: 'eq' as const, value: keyHash }];

  const seriesQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [...SPEND_METRICS],
    filters,
    enabled: canAnalytics,
  });
  const modelsQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [...SPEND_METRICS],
    dimensions: [DIMENSIONS.model],
    filters,
    orderBy: { field: METRICS.totalUsage, direction: 'desc' },
    granular: false,
    // One past the rows shown, to know whether there are more.
    limit: MODEL_LIMIT + 1,
    enabled: canAnalytics,
  });

  if (!canAnalytics) return null;

  const series = readState(seriesQuery, online);
  const models = readState(modelsQuery, online);
  const states = [series, models];
  const warned = states.some((state) =>
    state.data?.warnings.some((warning) => warning.trim() !== '')
  );
  // Both must settle first: either one can still bring the warning that
  // disqualifies the other.
  const loading = states.some((state) => !state.settled);
  const failed = states.filter((state) => state.data === undefined);
  const refreshFailed = states.filter((state) => state.data !== undefined && state.query.error);
  const refreshWaits = refreshFailed.map((state) => waitUntil(state.query) ?? 0);
  const refreshWait = Math.min(...refreshWaits);

  const nothingRecorded =
    failed.length === 0 &&
    states.every(
      (state) =>
        !state.data!.truncated &&
        adaptRows(state.data!.rows).every(
          (row) => readNumber(row, COST_COLUMN) === 0 && readNumber(row, METRICS.requestCount) === 0
        )
    );

  let content: React.ReactNode;
  if (warned) {
    content = (
      <Panel
        title="Breakdown unavailable for this key"
        body="OpenRouter could not confirm that these figures cover only this key, so none are shown."
      />
    );
  } else if (loading) {
    content = (
      <>
        <SkeletonChart accessibilityLabel="Loading spend for this key" />
        <SkeletonBars rows={3} accessibilityLabel={null} />
      </>
    );
  } else if (failed.length === 2 && failed.every((state) => state.offline || state.error)) {
    content = <LoadError states={failed} />;
  } else if (nothingRecorded) {
    content = (
      <Panel
        title="No activity in this window"
        body="No spend or requests were recorded for this key."
      />
    );
  } else {
    content = (
      <>
        {series.data ? (
          <SpendChart state={series} timeRange={timeRange} />
        ) : series.offline || series.error ? (
          <LoadError states={[series]} />
        ) : (
          // Settled with neither rows nor a failure: a retry is running.
          <SkeletonChart accessibilityLabel="Loading spend for this key" />
        )}
        {models.data ? (
          <TopModels state={models} />
        ) : models.offline || models.error ? (
          <LoadError states={[models]} />
        ) : (
          <SkeletonBars rows={3} accessibilityLabel="Loading top models" />
        )}
      </>
    );
  }

  return (
    <Section gap={theme.spacing.sm}>
      <SectionHeader title="Where it went" />
      <Segmented
        options={RANGE_SEGMENTS}
        value={range}
        onChange={setRange}
        accessibilityLabel="Spend breakdown range"
      />
      <Text variant="caption" tone="tertiary">
        {range === '24h'
          ? timeRange.label
          : `${timeRange.label}. Today is not included; 24H covers it.`}
      </Text>
      {!warned && refreshFailed.length > 0 ? (
        <PartialNotice
          failedCount={refreshFailed.length}
          phrase="Couldn't refresh this breakdown"
          onRetry={() => retryUnlessWaiting(refreshFailed.map((state) => state.query))}
          busy={refreshFailed.some((state) => state.query.isFetching)}
          paused={refreshFailed.every((state) => state.query.fetchStatus === 'paused')}
          disabledUntil={refreshWait > 0 ? refreshWait : undefined}
          retryAccessibilityLabel="Retry spend breakdown"
          announceOnMount
        />
      ) : null}
      {content}
    </Section>
  );
}
