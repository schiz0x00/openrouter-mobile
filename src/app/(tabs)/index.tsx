/**
 * Overview — the home tab.
 *
 * Answers, in this order: how much is left, how fast it is going, and is
 * anything wrong. Nothing else earns the top of the screen.
 *
 * The one structural decision here is that the hero *changes meaning* with the
 * credential, because the API forces it to:
 *
 *   - Management key -> `GET /credits` gives a real account balance. That is
 *     the hero.
 *   - Regular key    -> there is no account balance endpoint a regular key can
 *     reach. Rather than showing a zero, a dash, or a made-up account figure,
 *     the hero becomes this key's own spend from `GET /key`, labelled as
 *     key-scoped in the caption, with a `GatedState` underneath naming exactly
 *     what is missing. A regular key cannot see the account behind it; the UI
 *     says so instead of guessing.
 *
 * Everything built on `/analytics/query` is behind `useCan('analytics.query')`.
 * The sections are replaced by a gated panel, not hidden, so a regular-key user
 * learns that the data exists and which credential unlocks it.
 */

import { Link, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Linking, StyleSheet, View } from 'react-native';

import { RankedBars, TimeSeriesChart } from '../../components/charts';
import {
  Button,
  Chip,
  EmptyState,
  ErrorState,
  GatedState,
  LoadingState,
  MoneyDisplay,
  ProgressMeter,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  Skeleton,
  SkeletonChart,
  SkeletonStats,
  Stat,
  Surface,
  Text,
} from '../../components/ui';
import { useAnalytics, useCredits, useKeyInfo } from '../../hooks/queries';
import { adaptRows, DIMENSIONS, METRICS } from '../../lib/analytics/rows';
import {
  buildRanked,
  buildTimeSeries,
  describeShape,
  percentChange,
  type RankedItem,
} from '../../lib/analytics/series';
import { summarizeBalance, summarizeKeyUsage, summarizeRows } from '../../lib/analytics/summary';
import { KEYS_URL, MANAGEMENT_KEYS_URL } from '../../lib/api/capabilities';
import { toApiError } from '../../lib/api/errors';
import type { KeyInfo } from '../../lib/api/schemas';
import {
  RANGE_OPTIONS,
  buildTimeRange,
  formatLastUpdated,
  formatRangeLabel,
  type RangeKey,
  type TimeRange,
} from '../../lib/format/dates';
import { formatInteger, formatMoney, formatPercent, formatTokens } from '../../lib/format/numbers';
import {
  useCan,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../../state/credential';
import { useTheme } from '../../theme/ThemeProvider';

/**
 * The state components centre themselves with `flex: 1`, which is right for a
 * full screen and collapses to nothing inside a section. Overriding the basis
 * makes them content-sized wherever they are nested.
 */
const STATE = { flexBasis: 'auto' } as const;

/** Lets a full-screen branch's `flex: 1` have a height to divide. */
const FILL = { flexGrow: 1 } as const;

/** Shared empty array, so a not-yet-loaded chart keeps a stable prop identity. */
const EMPTY_NUMBERS: readonly number[] = [];

/**
 * The metrics this tab asks for, named exactly as `/analytics/query` names
 * them. They come from `lib/analytics/rows.ts` rather than being written out
 * again here, because the two names are not interchangeable: the engine's
 * spend metric is `total_usage`, and asking for `cost` returns a row set with
 * no such column in it. A screen that names a metric the API does not have
 * gets no error — it gets zeroes, which is the most expensive kind of wrong.
 */
const STAT_METRICS = [
  METRICS.totalUsage,
  METRICS.requestCount,
  METRICS.tokensPrompt,
  METRICS.tokensCompletion,
  METRICS.reasoningTokens,
] as const;

/** The column the chart and the ranking read once `adaptRows` has renamed it. */
const COST_COLUMN = 'cost';

const MODEL_DIMENSION = DIMENSIONS.model;
const MODEL_METRICS = [METRICS.totalUsage, METRICS.requestCount];
/** Bars shown before buildRanked collapses the remainder into an "N more" row. */
const MODEL_LIMIT = 6;

/**
 * The "Updated N min ago" line, and the only place in the app that needs a
 * clock.
 *
 * This used to be a `useNow()` hook called by `OverviewScreen`, so every 30
 * seconds the whole screen re-rendered: six mounted react-query observers, four
 * `useAnalytics` subscriptions, five derived `useMemo`s and a time-series chart,
 * to move one line of text by a few words. React Compiler narrows how much
 * *JSX* that rebuilds, but it cannot stop the component function, its hooks, or
 * the observers' own per-render bookkeeping from running.
 *
 * Owning the interval here instead means the tick re-renders one `Text` and
 * nothing else. The `suffix` is already-formatted text that never changes on
 * its own, so passing it keeps the whole line inside this component.
 */
function FreshnessNote({
  timestamp,
  suffix,
  intervalMs = 30_000,
}: {
  timestamp: number | null;
  suffix: string;
  intervalMs?: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);

  return (
    <Text variant="caption" tone="tertiary">
      {`${formatLastUpdated(timestamp, now)}${suffix}`}
    </Text>
  );
}

/**
 * The window immediately before the selected one, same width. Used for
 * period-over-period deltas, and only ever to *subtract* from a total the
 * server already computed.
 */
function previousPeriod(current: TimeRange): TimeRange {
  const spanMs = current.end.getTime() - current.start.getTime();
  return {
    ...current,
    start: new Date(current.start.getTime() - spanMs),
    end: new Date(current.start.getTime()),
  };
}

/**
 * Narrows a query to a previous window.
 *
 * `useAnalytics` accepts an explicit `timeRange` for exactly this case. The
 * earlier version of this screen tried to express the comparison as a pair of
 * `date` filters layered on top of the current `time_range`, which cannot
 * work: a filter only ever *narrows* the range it is applied to, so the
 * previous window intersected with the current one is empty, every delta
 * rendered nothing, and the "no comparison available" path silently became
 * the only outcome.
 */

/** Mean spend per calendar day, for the "how fast am I burning it" caption. */
function dailyMean(series: { mean: number; granularity: TimeRange['granularity'] }): number {
  const bucketsPerDay =
    series.granularity === 'hour' ? 24 : series.granularity === 'day' ? 1 : 1 / 7;
  return series.mean * bucketsPerDay;
}

/**
 * Period-over-period change, or `null` — which `Stat` renders as no delta at
 * all. A missing comparison is not a zero change, and showing `0%` for "we do
 * not know" is how a dashboard ends up confidently wrong.
 *
 * An unavailable *current* value is refused for the same reason. An average
 * over zero requests does not fall by 100%, it is undefined — and the value
 * beside it is already rendering "—", so a red "↓ 100%" underneath claims both
 * that there is no average and that the average collapsed.
 */
function delta(
  current: number | null | undefined,
  previous: number | null | undefined
): number | null {
  if (current === null || current === undefined) return null;
  if (previous === null || previous === undefined) return null;
  return percentChange(current, previous);
}

/**
 * `summarizeKeyUsage` declares `is_free_tier` as an optional boolean while the
 * schema — correctly, since OpenRouter can send `null` — makes it nullable.
 * The gap is normalised at the call site rather than by loosening either type.
 */
function keyUsageInput(info: KeyInfo | null) {
  if (!info) return null;
  return { ...info, is_free_tier: info.is_free_tier ?? undefined };
}

export default function OverviewScreen() {
  const theme = useTheme();
  const router = useRouter();

  const status = useCredentialStore((s) => s.status);
  const credentialError = useCredentialStore((s) => s.error);
  const keyLabel = useCredentialStore((s) => s.profile?.label ?? null);
  const verify = useCredentialStore((s) => s.verify);
  const tier = useCredentialTier();
  const connected = useIsConnected();
  const canAnalytics = useCan('analytics.query');
  const canBalance = useCan('credits.balance');

  const [range, setRange] = useState<RangeKey>('7d');

  // Both windows are derived from the selection and then handed to every
  // query by identity. Passing `range` alone made each call build its *own*
  // range with `new Date()`, so the grid the chart zero-filled was pinned to
  // the moment the range was last changed while the query slid forward on
  // every refetch.
  const timeRange = useMemo(() => buildTimeRange(range), [range]);
  const previous = useMemo(() => previousPeriod(timeRange), [timeRange]);

  const analyticsEnabled = connected && canAnalytics;

  const keyQuery = useKeyInfo(tier, connected);
  const creditsQuery = useCredits(tier, connected);
  const seriesQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [METRICS.totalUsage],
    enabled: analyticsEnabled,
  });
  const statsQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [...STAT_METRICS],
    enabled: analyticsEnabled,
  });
  const previousQuery = useAnalytics({
    tier,
    range,
    // An explicit window, not a filter: the comparison period is genuinely a
    // different window, and it has to be requested as one.
    timeRange: previous,
    metrics: [...STAT_METRICS],
    enabled: analyticsEnabled,
  });
  const modelsQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [...MODEL_METRICS],
    dimensions: [MODEL_DIMENSION],
    // `order_by` has to name a column the *server* returned, which is
    // `total_usage`; `cost` is the name `adaptRows` introduces afterwards.
    orderBy: { field: METRICS.totalUsage, direction: 'desc' },
    // A ranking, not a series. With the window's `granularity` still on, this
    // returned one row per (day × model), and `group_limit: 7` then cut models
    // off *inside every single day* — so the "Top models" list was really the
    // top models of each day, and a model that spent all week on a long-tail
    // route could be missing from a period it dominated. Without a granularity
    // the engine returns one row per model across the whole window, which is
    // what the ranking is, and `limit` does the one honest cut.
    granular: false,
    limit: MODEL_LIMIT + 1,
    enabled: analyticsEnabled,
  });

  const onRefresh = useCallback(() => {
    void verify();
    void keyQuery.refetch();
    void creditsQuery.refetch();
    void seriesQuery.refetch();
    void statsQuery.refetch();
    void previousQuery.refetch();
    void modelsQuery.refetch();
  }, [verify, keyQuery, creditsQuery, seriesQuery, statsQuery, previousQuery, modelsQuery]);

  // `previousQuery` is in the refresh set and in this flag. It drives the
  // period-over-period deltas, so leaving it out meant a pull-to-refresh
  // updated the current period's numbers while the "vs previous period"
  // underneath them kept their 5-minute-stale values — a delta computed
  // against a window the user had just explicitly asked to be re-read.
  const refreshing =
    keyQuery.isFetching ||
    creditsQuery.isFetching ||
    seriesQuery.isFetching ||
    statsQuery.isFetching ||
    previousQuery.isFetching ||
    modelsQuery.isFetching;

  const series = useMemo(
    () =>
      seriesQuery.data
        ? buildTimeSeries(adaptRows(seriesQuery.data.rows), {
            valueColumn: COST_COLUMN,
            range: timeRange,
          })
        : null,
    [seriesQuery.data, timeRange]
  );

  const stats = useMemo(
    () => (statsQuery.data ? summarizeRows(adaptRows(statsQuery.data.rows)) : null),
    [statsQuery.data]
  );

  /*
   * The chart's `geometry`, `a11y` and pan-gesture memos are keyed on these
   * two arrays. Handing it `series.points.map(...)` inline allocated fresh
   * arrays on every parent render, so none of them ever hit: the path was
   * rebuilt, the peak re-spread and the gesture re-created on every keystroke
   * anywhere in the tree. `series` is itself memoised, so keying on it makes
   * the derived arrays referentially stable for as long as the data is.
   */
  const chartTimestamps = useMemo(
    () => series?.points.map((point) => point.t) ?? EMPTY_NUMBERS,
    [series]
  );
  const chartValues = useMemo(
    () => series?.points.map((point) => point.v) ?? EMPTY_NUMBERS,
    [series]
  );

  /**
   * Deltas exist only when the comparison window genuinely produced numbers.
   * Two ways that can fail, both of which render "no delta": the request
   * failed, or the previous window was genuinely empty — in which case there
   * is no ratio to report, and a `0%` would be a fabricated one.
   */
  const previousStats = useMemo(() => {
    if (!previousQuery.data) return null;
    const summary = summarizeRows(adaptRows(previousQuery.data.rows));
    return summary.isEmpty ? null : summary;
  }, [previousQuery.data]);

  const topModels = useMemo(
    () =>
      modelsQuery.data
        ? buildRanked(adaptRows(modelsQuery.data.rows), {
            dimension: MODEL_DIMENSION,
            valueColumn: COST_COLUMN,
            limit: MODEL_LIMIT,
          })
        : [],
    [modelsQuery.data]
  );

  const keyUsage = useMemo(
    () => summarizeKeyUsage(keyUsageInput(keyQuery.data ?? null)),
    [keyQuery.data]
  );
  const balance = useMemo(() => summarizeBalance(creditsQuery.data ?? null), [creditsQuery.data]);

  const freshness = useMemo(() => {
    const stamps = [
      keyQuery.dataUpdatedAt,
      creditsQuery.dataUpdatedAt,
      seriesQuery.dataUpdatedAt,
      statsQuery.dataUpdatedAt,
      modelsQuery.dataUpdatedAt,
    ].filter((value): value is number => typeof value === 'number' && value > 0);
    return stamps.length > 0 ? Math.max(...stamps) : null;
  }, [
    keyQuery.dataUpdatedAt,
    creditsQuery.dataUpdatedAt,
    seriesQuery.dataUpdatedAt,
    statsQuery.dataUpdatedAt,
    modelsQuery.dataUpdatedAt,
  ]);

  const openModel = useCallback(
    (item: RankedItem) => {
      // The collapsed remainder is not a model, and neither is a blank or
      // `unknown` model cell — routing to `/model/unknown` lands on a model
      // screen that 404s. A model id is always `author/slug`.
      if (item.key === '__other__' || !item.key.includes('/')) return;
      router.push({ pathname: '/model/[id]', params: { id: item.key } });
    },
    [router]
  );

  /* ------------------------------------------------------ no credential -- */

  if (status === 'disconnected' || status === 'invalid') {
    return (
      <Screen testID="overview-connect-prompt" contentStyle={FILL}>
        <View style={{ flex: 1, justifyContent: 'center', paddingBottom: theme.spacing.huge }}>
          <EmptyState
            title={status === 'invalid' ? 'That key was rejected' : 'No API key connected'}
            body={
              status === 'invalid'
                ? 'OpenRouter did not accept the stored key, so there is nothing to report. Connect a different key to continue.'
                : 'OpenRouter has no way to tell this app who you are until it has a key. Connect an OpenRouter API key and this screen becomes your balance, your burn rate and your top models.'
            }
          />
          {credentialError?.remedy ? (
            <Text
              variant="caption"
              tone="tertiary"
              center
              style={{ paddingHorizontal: theme.spacing.huge }}
            >
              {credentialError.remedy}
            </Text>
          ) : null}
          <Link href="/connect" asChild>
            <Button label="Connect an API key" block style={{ marginTop: theme.spacing.xl }} />
          </Link>
        </View>
      </Screen>
    );
  }

  // A stored key that has not been checked yet. Nothing on this screen may be
  // shown before the tier is known, because every section below is gated on it.
  if (!connected) {
    return (
      <Screen testID="overview-checking" contentStyle={FILL}>
        <LoadingState label="Checking your key" />
      </Screen>
    );
  }

  /* ------------------------------------------------------------- screen -- */

  const analyticsError = seriesQuery.error
    ? toApiError(seriesQuery.error)
    : statsQuery.error
      ? toApiError(statsQuery.error)
      : null;

  const totalTokens = stats ? stats.promptTokens + stats.completionTokens : null;
  const hasActivity = stats !== null && !stats.isEmpty;
  const showEmpty = analyticsEnabled && hasActivity === false;

  return (
    <Screen onRefresh={onRefresh} refreshing={refreshing} testID="overview-screen">
      {/* ---------------------------------------------------------- header */}
      <View style={{ gap: theme.spacing.md }}>
        <Text variant="title1">Overview</Text>
        {/* The range only drives the analytics sections below, so it is not
            offered to a credential that cannot reach them. A control that
            changes nothing is worse than no control. */}
        {canAnalytics ? (
          <Segmented
            options={RANGE_OPTIONS.map((option) => ({
              value: option.key,
              label: option.shortLabel,
            }))}
            value={range}
            onChange={setRange}
            accessibilityLabel="Reporting period"
          />
        ) : null}
        <FreshnessNote timestamp={freshness} suffix={canAnalytics ? ` · ${timeRange.label}` : ''} />
      </View>

      {/* ------------------------------------------------------------ hero */}
      <Section>
        <SectionHeader title={canBalance ? 'Account balance' : 'This key'} />
        {canBalance ? (
          creditsQuery.isPending ? (
            <Skeleton height={44} width="55%" />
          ) : creditsQuery.error ? (
            <ErrorState
              compact
              style={STATE}
              error={toApiError(creditsQuery.error)}
              onRetry={() => void creditsQuery.refetch()}
            />
          ) : (
            <View style={{ gap: theme.spacing.sm }}>
              <MoneyDisplay
                amount={balance.remaining}
                caption={`${formatMoney(balance.used)} of ${formatMoney(balance.purchased)} used`}
              />
              <ProgressMeter
                value={balance.utilisation}
                tone={
                  balance.utilisation !== null && balance.utilisation >= 0.9 ? 'danger' : 'accent'
                }
                caption="Credits used"
              />
            </View>
          )
        ) : keyQuery.isPending ? (
          <Skeleton height={44} width="55%" />
        ) : keyQuery.error ? (
          <ErrorState
            compact
            style={STATE}
            error={toApiError(keyQuery.error)}
            onRetry={() => void keyQuery.refetch()}
          />
        ) : (
          <View style={{ gap: theme.spacing.sm }}>
            <MoneyDisplay
              amount={keyUsage.usage}
              caption="Spend on this key — not your account balance"
            />
          </View>
        )}

        {!canBalance ? (
          <GatedState
            capability="credits.balance"
            onRequestManagementKey={() => void Linking.openURL(MANAGEMENT_KEYS_URL)}
          />
        ) : null}
      </Section>

      {/* One panel stands in for all three analytics sections below. They are
          not hidden silently — the reason and the remedy are stated once, at
          the point the reader first hits the missing data. */}
      {canAnalytics ? null : (
        <GatedState
          capability="analytics.query"
          onRequestManagementKey={() => void Linking.openURL(MANAGEMENT_KEYS_URL)}
        />
      )}

      {/* ------------------------------------------------- spend over time */}
      {canAnalytics ? (
        <Section>
          <SectionHeader title={`Spend over time · ${timeRange.shortLabel}`} />
          {seriesQuery.isPending ? (
            <View style={{ gap: theme.spacing.md }}>
              <SkeletonChart height={190} />
              <Skeleton width="70%" height={13} />
            </View>
          ) : seriesQuery.error ? (
            <ErrorState
              compact
              style={STATE}
              error={toApiError(seriesQuery.error)}
              onRetry={() => void seriesQuery.refetch()}
            />
          ) : showEmpty ? (
            <EmptyState
              compact
              style={STATE}
              title={`No requests · ${timeRange.label.toLowerCase()}`}
              body="This key is connected and OpenRouter answered, but nothing was billed in this window. Widen the period, or run a request through OpenRouter and pull to refresh."
            />
          ) : series && series.points.length > 0 ? (
            <View style={{ gap: theme.spacing.sm }}>
              <TimeSeriesChart
                timestamps={chartTimestamps}
                values={chartValues}
                granularity={series.granularity}
                valueKind="money"
                height={190}
              />
              <Text variant="caption" tone="tertiary">
                {[
                  `${formatMoney(series.total)} total`,
                  describeShape(series),
                  `~${formatMoney(dailyMean(series))}/day`,
                ].join(' · ')}
              </Text>
              <Text variant="micro" tone="tertiary">
                {formatRangeLabel(timeRange.start, timeRange.end)}
              </Text>
            </View>
          ) : null}
        </Section>
      ) : null}

      {/* -------------------------------------------------------- stat row */}
      {canAnalytics ? (
        <Section>
          <SectionHeader title={`This period · ${timeRange.label.toLowerCase()}`} />
          {analyticsError ? (
            <ErrorState
              compact
              style={STATE}
              error={analyticsError}
              onRetry={() => {
                void statsQuery.refetch();
                void seriesQuery.refetch();
              }}
            />
          ) : statsQuery.isPending ? (
            <SkeletonStats count={4} />
          ) : stats ? (
            <View style={[styles.grid, { rowGap: theme.spacing.lg }]}>
              <Stat
                label="Requests"
                value={formatInteger(stats.requests)}
                higherIsBetter={false}
                delta={delta(stats.requests, previousStats?.requests)}
                style={styles.cell}
              />
              <Stat
                label="Tokens"
                value={formatTokens(totalTokens)}
                higherIsBetter={false}
                delta={delta(
                  totalTokens,
                  previousStats ? previousStats.promptTokens + previousStats.completionTokens : null
                )}
                style={styles.cell}
              />
              <Stat
                label="Cost per request"
                value={formatMoney(stats.costPerRequest)}
                higherIsBetter={false}
                // No `?? 0`: the value above already renders "—" when the
                // average is undefined, and a "↓ 100%" under it would say the
                // average both does not exist and fell by a hundred percent.
                delta={delta(stats.costPerRequest, previousStats?.costPerRequest)}
                style={styles.cell}
              />
              {stats.reasoningShare !== null ? (
                <Stat
                  label="Reasoning share"
                  value={formatPercent(stats.reasoningShare, { decimals: 0 })}
                  detail={`of ${formatTokens(stats.completionTokens)} output`}
                  style={styles.cell}
                />
              ) : (
                <Stat
                  label="Reasoning share"
                  value="—"
                  detail="No output tokens"
                  style={styles.cell}
                />
              )}
            </View>
          ) : null}
          {statsQuery.data?.truncated ? <TruncationNote /> : null}
        </Section>
      ) : null}

      {/* ------------------------------------------------------ key limits */}
      {/* Not "This key": for a regular credential the hero above is already
          titled "This key" and already shows this same spend figure, and two
          sections with one name and one number is a screen arguing with
          itself. This one is about the cap. */}
      <Section>
        <SectionHeader title="Key limits" />
        {keyQuery.isPending ? (
          <Skeleton width="100%" height={64} radius={theme.radius.md} />
        ) : keyQuery.error ? (
          <ErrorState
            compact
            style={STATE}
            error={toApiError(keyQuery.error)}
            onRetry={() => void keyQuery.refetch()}
          />
        ) : (
          <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
            <View style={styles.spread}>
              <Text variant="bodyStrong" numberOfLines={1} style={styles.spreadText}>
                {keyLabel ?? 'Connected key'}
              </Text>
              <Text variant="callout" tone="secondary" tabular>
                {formatMoney(keyUsage.usage)}
              </Text>
            </View>

            {keyUsage.isUncapped ? (
              <>
                <ProgressMeter value={null} tone="warning" caption="Spend cap" />
                <Text variant="caption" tone="warning">
                  This key has no spend cap, so a runaway loop bills the account until you notice.
                  It is the single largest blast radius on the account.
                </Text>
                <Link href={KEYS_URL}>
                  <Text variant="captionStrong" tone="accent" style={styles.link}>
                    Set a limit at openrouter.ai/settings/keys ›
                  </Text>
                </Link>
              </>
            ) : (
              <>
                <ProgressMeter
                  value={keyUsage.limitUsed}
                  tone={
                    keyUsage.limitUsed !== null && keyUsage.limitUsed >= 0.9
                      ? 'danger'
                      : keyUsage.limitUsed !== null && keyUsage.limitUsed >= 0.7
                        ? 'warning'
                        : 'accent'
                  }
                  caption={
                    keyUsage.limit !== null
                      ? `Used against a ${formatMoney(keyUsage.limit)} cap`
                      : 'Used against this key’s limit'
                  }
                />
                {keyUsage.limitRemaining !== null ? (
                  <Text variant="caption" tone="tertiary">
                    {`${formatMoney(keyUsage.limitRemaining)} left`}
                  </Text>
                ) : null}
              </>
            )}

            <View style={styles.keyStats}>
              <Stat
                label="Today"
                detail="Current UTC day"
                value={formatMoney(keyUsage.daily)}
                align="left"
                style={styles.keyStat}
              />
              <Stat
                label="This week"
                detail="Current week"
                value={formatMoney(keyUsage.weekly)}
                align="left"
                style={styles.keyStat}
              />
              <Stat
                label="This month"
                detail="Current month"
                value={formatMoney(keyUsage.monthly)}
                align="left"
                style={styles.keyStat}
              />
            </View>
          </Surface>
        )}
      </Section>

      {/* ------------------------------------------------------ top models */}
      {canAnalytics ? (
        <Section>
          <SectionHeader title="Top models" />
          {modelsQuery.isPending ? (
            <View style={{ gap: theme.spacing.md }}>
              <Skeleton width="80%" height={13} />
              <Skeleton width="65%" height={13} />
              <Skeleton width="70%" height={13} />
            </View>
          ) : modelsQuery.error ? (
            <ErrorState
              compact
              style={STATE}
              error={toApiError(modelsQuery.error)}
              onRetry={() => void modelsQuery.refetch()}
            />
          ) : topModels.length === 0 ? (
            <EmptyState
              compact
              style={STATE}
              title="No model spend in this window"
              body="Top models come from the same analytics query as the chart above, so an empty window here means no requests were billed, not that the breakdown failed."
            />
          ) : (
            <View style={{ gap: theme.spacing.md }}>
              <RankedBars
                items={topModels}
                formatValue={(value) => formatMoney(value)}
                formatDetail={(item) =>
                  item.key === '__other__' ? undefined : formatPercent(item.share, { decimals: 0 })
                }
                onPressItem={openModel}
                maxRows={MODEL_LIMIT + 1}
                colors={theme.series}
              />
              {modelsQuery.data?.truncated ? <TruncationNote /> : null}
            </View>
          )}
        </Section>
      ) : null}
    </Screen>
  );
}

/**
 * Shown whenever `/analytics/query` reports `metadata.truncated`. A top-N cut
 * makes the total smaller than reality, and a quietly wrong total on a spend
 * dashboard is the worst bug this app could ship — so it is stated, not implied.
 */
function TruncationNote() {
  return (
    <View style={styles.noteRow}>
      <Chip label="Partial total" tone="warning" />
      <Text variant="micro" tone="tertiary" style={styles.noteText}>
        OpenRouter capped this breakdown at the largest groups, so the totals exclude smaller
        entries.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: '47%', marginBottom: 20 },
  spread: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  spreadText: { flexShrink: 1, marginRight: 12 },
  // `gap` matches Spacing.md. `flexBasis` + `flexGrow` rather than a fixed
  // third: three money figures side by side do not fit a 320pt phone, and this
  // wraps to a second row instead of running off the edge.
  keyStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  keyStat: { flexGrow: 1, flexBasis: 96, minWidth: 0 },
  link: { paddingVertical: 4 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 12 },
  noteText: { flex: 1 },
});
