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
 *     key-scoped in the caption, with a `ManagementGate` underneath naming exactly
 *     what is missing. A regular key cannot see the account behind it; the UI
 *     says so instead of guessing.
 *
 * Everything built on `/analytics/query` is behind `useCan('analytics.query')`.
 * The sections are replaced by a gated panel, not hidden, so a regular-key user
 * learns that the data exists and which credential unlocks it.
 */

import { Link, useRouter } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { RankedBars, TimeSeriesChart } from '../../components/charts';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ManagementGate } from '../../components/ManagementGate';
import { ResetCountdown } from '../../components/ResetCountdown';
import {
  Button,
  Chip,
  consumptionTone,
  EmptyState,
  ErrorState,
  MoneyDisplay,
  ProgressMeter,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  Skeleton,
  SkeletonChart,
  SkeletonPulse,
  SkeletonStats,
  Stat,
  Surface,
  Text,
} from '../../components/ui';
import { useAnalytics, useCredits, useKeyInfo } from '../../hooks/queries';
import { useTabWarm } from '../../hooks/useTabWarm';
import { adaptRows, DIMENSIONS, METRICS } from '../../lib/analytics/rows';
import {
  buildRanked,
  buildTimeSeries,
  describeShape,
  percentChange,
  type RankedItem,
} from '../../lib/analytics/series';
import { summarizeBalance, summarizeKeyUsage, summarizeRows } from '../../lib/analytics/summary';
import { KEYS_URL } from '../../lib/api/capabilities';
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
 * First paint, while the stored key is being verified.
 *
 * §6.9's first-load row is "Skeleton shaped like the real content at the real
 * height — (never a centred spinner)", and §10 A17 lists a centred spinner as
 * an anti-goal, so this is the screen's own layout at the same heights: the
 * title block, the hero figure, the 190pt chart well, the four stat tiles, the
 * 64pt key card and the top-model rows. The tier is not known yet, so this
 * shows the full-management layout — a skeleton that is slightly too long
 * costs one frame of scrollbar, and a spinner costs the reader every
 * orientation cue the layout was about to give them.
 */
function OverviewSkeleton() {
  const theme = useTheme();
  // One pulse for the whole page: fourteen blocks, one animation.
  return (
    <SkeletonPulse style={{ gap: theme.spacing.xl }}>
      <View style={{ gap: theme.spacing.md }}>
        <Skeleton width="42%" height={30} />
        <Skeleton width="100%" height={44} radius={theme.radius.sm} />
        <Skeleton width="60%" height={13} />
      </View>

      <Section>
        <SectionHeader title="Account balance" />
        <Skeleton height={44} width="55%" />
        <Skeleton height={18} width="70%" />
      </Section>

      <Section>
        <SectionHeader title="Spend over time · 7D" />
        <SkeletonChart height={190} />
        <Skeleton width="70%" height={13} />
      </Section>

      <Section>
        <SectionHeader title="This period · last 7 days" />
        <SkeletonStats count={4} />
      </Section>

      <Section>
        <SectionHeader title="Key limits" />
        <Skeleton width="100%" height={64} radius={theme.radius.md} />
      </Section>

      <Section>
        <SectionHeader title="Top models" />
        <View style={{ gap: theme.spacing.md }}>
          <Skeleton width="80%" height={13} />
          <Skeleton width="65%" height={13} />
          <Skeleton width="70%" height={13} />
        </View>
      </Section>
    </SkeletonPulse>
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

  const warm = useTabWarm();
  const analyticsEnabled = connected && canAnalytics && warm;

  const keyQuery = useKeyInfo(tier, connected && warm);
  const creditsQuery = useCredits(tier, connected && warm);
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
    // `verify()` is itself a `GET /key`, and the store writes its answer under
    // `keyQuery`'s cache entry, so the key query is not refetched here too:
    // that was the same request twice on every pull.
    void verify();
    void creditsQuery.refetch();
    void seriesQuery.refetch();
    void statsQuery.refetch();
    void previousQuery.refetch();
    void modelsQuery.refetch();
  }, [verify, creditsQuery, seriesQuery, statsQuery, previousQuery, modelsQuery]);

  // `previousQuery` is in the refresh set and in this flag. It drives the
  // period-over-period deltas, so leaving it out meant a pull-to-refresh
  // updated the current period's numbers while the "vs previous period"
  // underneath them kept their 5-minute-stale values — a delta computed
  // against a window the user had just explicitly asked to be re-read.
  //
  // A *re*-read, not a first read: with skeletons on screen there is nothing
  // to re-read, and the native pull spinner plus the refresh line over a
  // skeleton announced a refresh of data that had never loaded.
  const refreshing = [
    keyQuery,
    creditsQuery,
    seriesQuery,
    statsQuery,
    previousQuery,
    modelsQuery,
  ].some((query) => query.isFetching && query.data !== undefined && !query.isPlaceholderData);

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

  /**
   * The §6.9 "refresh failed, cache valid" case: a query whose *most recent*
   * attempt failed while its earlier data is still rendered below.
   *
   * `query.error && query.data !== undefined` is that state exactly. TanStack
   * v5 reports a failed background refetch by keeping `data` and setting
   * `error`, while a failure with nothing cached reports `status: 'error'` and
   * each section renders its own `ErrorState` instead. Reading `isError` alone
   * would miss the first case; reading `error` alone would mislabel the second
   * as "showing data from…" when there is no data at all.
   *
   * The newest failure wins, so a transport failure anywhere in the batch
   * reports as offline rather than as a generic refresh failure.
   */
  const staleError = useMemo(() => {
    const failed = [
      previousQuery,
      keyQuery,
      creditsQuery,
      seriesQuery,
      statsQuery,
      modelsQuery,
    ].find((query) => query.error !== null && query.data !== undefined);
    return failed?.error ? toApiError(failed.error) : null;
  }, [previousQuery, keyQuery, creditsQuery, seriesQuery, statsQuery, modelsQuery]);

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
          {/*
            `router.push`, not `<Link asChild>`.

            This was `<Link href="/connect" asChild><Button …/></Link>`, which
            is the documented way to make a button navigate and did not work in
            the web build: on web `Link` delivers the press to its child as
            `onClick` (a MouseEvent handler), and its `onPress` variant refuses
            to navigate when the event is not one — while `Button` is a closed
            prop list that forwards `onPress` only, so the `onClick` was dropped
            and pressing the primary action of a fresh install did nothing.
            Every other navigation in this app is `router.push`, which is what
            the platform actually agrees on.
          */}
          <Button
            label="Connect an API key"
            block
            style={{ marginTop: theme.spacing.xl }}
            onPress={() => {
              router.push('/connect');
            }}
          />
        </View>
      </Screen>
    );
  }

  // A stored key that has not been checked yet. Nothing on this screen may be
  // shown before the tier is known, because every section below is gated on it.
  if (!connected) {
    return (
      <Screen testID="overview-checking" contentStyle={FILL}>
        <OverviewSkeleton />
      </Screen>
    );
  }

  /* ------------------------------------------------------------- screen -- */

  const totalTokens = stats ? stats.promptTokens + stats.completionTokens : null;

  /**
   * Whether the window that was asked about came back empty.
   *
   * Read from the **series this section renders**, not from `stats.isEmpty`.
   * Those are two different queries over two different metric sets, and the
   * earlier version drew the chart's empty verdict from the other one: while
   * the stat query was still in flight `hasActivity` was `false`, so a window
   * with a full day of spend rendered "No requests · last 7 days" until an
   * unrelated query resolved — and if that query failed, permanently.
   *
   * `peak === 0` is the honest test for a *spend* series: every bucket zero
   * means nothing was billed. It is not "the chart would be blank", which is
   * what a failed read looks like — that case is handled separately below.
   */
  const seriesEmpty = series !== null && series.peak === 0;

  // A range change keeps the previous window's rows on screen (see
  // `keepSameAccountData`) and the new ones replace them in one commit. While
  // that is pending the analytics sections are dimmed, so the reader can see
  // the figures are the old window's and nothing jumps when they change.
  const switching =
    seriesQuery.isPlaceholderData || statsQuery.isPlaceholderData || modelsQuery.isPlaceholderData;
  const switchingStyle = switching ? styles.switching : null;

  return (
    <Screen
      onRefresh={onRefresh}
      refreshing={refreshing}
      // §6.9: the `RefreshControl`'s title states the data's age, so a pull
      // that has not resolved yet still tells the user what they are looking at.
      // `null` leaves the title unset rather than asserting an age nobody has.
      refreshTitle={freshness === null ? undefined : formatLastUpdated(freshness)}
      testID="overview-screen"
    >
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
        <FreshnessNote
          timestamp={freshness}
          suffix={canAnalytics ? ` · ${timeRange.label}` : ''}
          error={staleError}
        />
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
                tone={consumptionTone(balance.utilisation)}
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

        {!canBalance ? <ManagementGate capability="credits.balance" /> : null}
      </Section>

      {/* One panel stands in for all three analytics sections below. They are
          not hidden silently — the reason and the remedy are stated once, at
          the point the reader first hits the missing data. */}
      {canAnalytics ? null : <ManagementGate capability="analytics.query" />}

      {/* ------------------------------------------------- spend over time */}
      {canAnalytics ? (
        <Section style={switchingStyle}>
          <SectionHeader title={`Spend over time · ${timeRange.shortLabel}`} />
          {seriesQuery.isPending ? (
            <View style={{ gap: theme.spacing.md }}>
              <SkeletonChart height={190} />
              <Skeleton width="70%" height={13} />
            </View>
          ) : series === null ? (
            // Nothing to plot and no read in flight: the section owns its own
            // failure. A *background* refetch failure is not this case — the
            // chart below keeps its data then, and the freshness line above
            // already reports the read as stale.
            seriesQuery.error ? (
              <ErrorState
                compact
                style={STATE}
                error={toApiError(seriesQuery.error)}
                onRetry={() => void seriesQuery.refetch()}
              />
            ) : null
          ) : seriesEmpty ? (
            <EmptyState
              compact
              style={STATE}
              title={`No spend recorded · ${timeRange.label.toLowerCase()}`}
              body="OpenRouter answered and nothing was billed in this window. Free-model requests cost nothing, so they do not appear here. Widen the period, or send a request through OpenRouter and pull to refresh."
            />
          ) : (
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
          )}
        </Section>
      ) : null}

      {/* -------------------------------------------------------- stat row */}
      {canAnalytics ? (
        <Section style={switchingStyle}>
          <SectionHeader title={`This period · ${timeRange.label.toLowerCase()}`} />
          {statsQuery.isPending ? (
            <SkeletonStats count={4} />
          ) : stats === null ? (
            // This row reports its own read, not the chart's: the numbers below
            // come from `statsQuery` alone, and letting the *series* query's
            // failure replace them hid a perfectly good set of totals behind an
            // error about a different request.
            statsQuery.error ? (
              <ErrorState
                compact
                style={STATE}
                error={toApiError(statsQuery.error)}
                onRetry={() => {
                  void statsQuery.refetch();
                  // The deltas need the comparison window too, so the retry
                  // re-reads it rather than leaving "no comparison" behind an
                  // error the reader just asked to be fixed.
                  void previousQuery.refetch();
                }}
              />
            ) : null
          ) : (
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
          )}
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
                  tone={consumptionTone(keyUsage.limitUsed)}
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
                {/* §7.2's `limit_reset` countdown. A cap with no reset period
                    refills never, which is worth stating under a meter that is
                    otherwise read as "this refills". */}
                <ResetCountdown
                  reset={keyQuery.data?.limit_reset ?? null}
                  fallback="Does not reset automatically"
                />
              </>
            )}

            {/* §7.2's free-model counter. It comes from `/key`, which both
                tiers can read, and it is reported as a daily allowance — a
                different quantity from the spend cap above, so it is a line of
                its own rather than a second bar in the same meter. */}
            {keyUsage.freeModelLimit !== null ? (
              <View style={{ gap: 2 }}>
                <View style={styles.spread}>
                  <Text variant="caption" tone="secondary">
                    Free-model requests today
                  </Text>
                  <Text variant="captionStrong" tabular>
                    {keyUsage.freeModelRemaining !== null
                      ? `${formatInteger(keyUsage.freeModelRemaining)} of ${formatInteger(
                          keyUsage.freeModelLimit
                        )} left`
                      : formatInteger(keyUsage.freeModelLimit)}
                  </Text>
                </View>
                <Text variant="micro" tone="tertiary">
                  {keyUsage.isFreeTier
                    ? 'Free models draw on this daily allowance instead of your credits.'
                    : 'Free models draw on a separate daily allowance, not on the spend cap above.'}
                </Text>
              </View>
            ) : null}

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
        <Section style={switchingStyle}>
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
  /** The previous window's figures, while the selected one loads. */
  switching: { opacity: 0.55 },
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
