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
 *     the hero, labelled "Left" so a remaining-balance `$0.00` can never be
 *     mistaken for Usage's `$0.00` period-spend hero.
 *   - Regular key    -> there is no account balance endpoint a regular key can
 *     reach. Rather than showing a zero, a dash, or a made-up account figure,
 *     the hero becomes this key's own spend from `GET /key`, labelled as
 *     key-scoped in the caption. One combined `ManagementGate` after Key
 *     limits names what is missing; a regular key cannot see the account
 *     behind it, and the UI says so once instead of twice.
 *
 * Everything built on `/analytics/query` is behind `useCan('analytics.query')`.
 * The current window's chart and stats come from ONE `useOverviewAnalytics`
 * call (the series is a subset of the stat response); the previous window is
 * a second, explicit-window read used only for deltas.
 *
 * Error contract: every error branch is gated on `data === undefined`.
 * TanStack Query keeps `data` and sets `error` on a failed background
 * refetch, so retained figures stay on screen under the stale FreshnessNote
 * instead of being swapped for an ErrorState. Only a total first-load
 * failure — every enabled read errored, nothing cached — replaces the
 * screen with a single ErrorState.
 */

import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { I18nManager, Pressable, StyleSheet, View } from 'react-native';

import { RankedBars, TimeSeriesChart } from '../../components/charts';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ManagementGate } from '../../components/ManagementGate';
import { ResetCountdown } from '../../components/ResetCountdown';
import { VendorLogo } from '../../components/VendorLogo';
import {
  announce,
  Button,
  Chip,
  consumptionTone,
  EmptyState,
  ErrorState,
  MoneyDisplay,
  PreviousWindowNote,
  ProgressMeter,
  Screen,
  ScreenTitle,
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
import { Icon } from '../../components/ui/Icon';
import { useQueryClient } from '@tanstack/react-query';
import {
  OVERVIEW_STAT_METRICS,
  settleOrPaused,
  useAnalytics,
  useCredits,
  useKeyInfo,
  useOverviewAnalytics,
  useProviderIcons,
  type OverviewAnalyticsData,
} from '../../hooks/queries';
import { useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import { adaptRows, DIMENSIONS, METRICS } from '../../lib/analytics/rows';
import {
  boundedDelta,
  buildRanked,
  describeShape,
  peakPoint,
  trendDirection,
  type BoundedDelta,
  type RankedItem,
} from '../../lib/analytics/series';
import { summarizeBalance, summarizeKeyUsage, summarizeRows } from '../../lib/analytics/summary';
import { CREDITS_URL, KEYS_URL } from '../../lib/api/capabilities';
import { ApiError, toApiError } from '../../lib/api/errors';
import type { KeyInfo } from '../../lib/api/schemas';
import { openExternal } from '../../lib/external';
import {
  RANGE_OPTIONS,
  formatDayLabel,
  formatLastUpdated,
  formatPointRangeLabel,
  type RangeKey,
  type TimeRange,
} from '../../lib/format/dates';
import {
  formatExact,
  formatInteger,
  formatMoney,
  formatPercent,
  formatTokens,
} from '../../lib/format/numbers';
import {
  useCan,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../../state/credential';
import { useAnalyticsRangeStore } from '../../state/analyticsRange';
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

/** The column the chart and the ranking read once `adaptRows` has renamed it. */
const COST_COLUMN = 'cost';

const MODEL_DIMENSION = DIMENSIONS.model;
const MODEL_METRICS = [
  METRICS.totalUsage,
  METRICS.requestCount,
  METRICS.tokensPrompt,
  METRICS.tokensCompletion,
];
/** Bars shown before buildRanked collapses the remainder into an "N more" row. */
const MODEL_LIMIT = 6;

/**
 * Volume-delta floors. Below these previous-period bases a percent is a true
 * ratio and a meaningless headline ("↑ 41937%" off a few hundred tokens), so
 * `boundedDelta` renders the absolute previous figure instead. Requests and
 * tokens have different notions of "small", hence two named floors.
 */
const MIN_REQUESTS_BASE = 1_000;
const MIN_TOKENS_BASE = 1_000_000;

/** The house touch-target floor, applied to the set-a-limit remedy row. */
const MIN_TOUCH_TARGET = 44;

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
        <SectionHeader title="Left" />
        <Skeleton height={44} width="55%" />
        <Skeleton height={18} width="70%" />
      </Section>

      <Section>
        <SectionHeader title="Spend over time" />
        <SkeletonChart height={190} />
        <Skeleton width="70%" height={13} />
      </Section>

      <Section>
        <SectionHeader title="This period" />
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
 *
 * `useAnalytics` accepts an explicit `timeRange` for exactly this case. The
 * earlier version of this screen tried to express the comparison as a pair of
 * `date` filters layered on top of the current `time_range`, which cannot
 * work: a filter only ever *narrows* the range it is applied to, so the
 * previous window intersected with the current one is empty, every delta
 * rendered nothing, and the "no comparison available" path silently became
 * the only outcome.
 */
function previousPeriod(current: TimeRange): TimeRange {
  const spanMs = current.end.getTime() - current.start.getTime();
  return {
    ...current,
    start: new Date(current.start.getTime() - spanMs),
    end: new Date(current.start.getTime()),
  };
}

/** Mean spend per calendar day, for the "how fast am I burning it" caption. */
function dailyMean(series: { mean: number; granularity: TimeRange['granularity'] }): number {
  const bucketsPerDay =
    series.granularity === 'hour' ? 24 : series.granularity === 'day' ? 1 : 1 / 7;
  return series.mean * bucketsPerDay;
}

interface StatDeltaView {
  delta: number | null;
  detail?: string;
}

/**
 * Turns a `boundedDelta` verdict into `Stat` props.
 *
 * A percent renders as the delta (callers pass `deltaTone="neutral"` for
 * volume, so growth is a fact rather than a verdict). A small-base verdict
 * renders no percent at all — the absolute previous figure rides in the
 * detail slot ("from 366 requests"), which is the honest comparison the
 * percent was pretending to make.
 */
function deltaForStat(
  bounded: BoundedDelta,
  formatPrevious: (previous: number) => string
): StatDeltaView {
  if (bounded.kind === 'percent') return { delta: bounded.value };
  if (bounded.kind === 'fromBase') {
    return { delta: null, detail: `from ${formatPrevious(bounded.previous)}` };
  }
  return { delta: null };
}

const NO_DELTA: BoundedDelta = { kind: 'none' };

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
  const hydrated = useCredentialStore((s) => s.hydrated);
  const credentialError = useCredentialStore((s) => s.error);
  const keyLabel = useCredentialStore((s) => s.profile?.label ?? null);
  const verify = useCredentialStore((s) => s.verify);
  const tier = useCredentialTier();
  const connected = useIsConnected();
  const canAnalytics = useCan('analytics.query');
  const canBalance = useCan('credits.balance');

  // The per-tab range store: Overview's scope only. `setRange('overview', …)`
  // leaves Usage's 30D default untouched.
  const range = useAnalyticsRangeStore((s) => s.overviewRange);
  const setRange = useAnalyticsRangeStore((s) => s.setRange);
  const handleRangeChange = useCallback((next: RangeKey) => setRange('overview', next), [setRange]);

  const warm = useTabWarm();
  const online = useIsOnline();
  const analyticsEnabled = connected && canAnalytics && warm;

  const keyQuery = useKeyInfo(tier, connected && warm);
  const creditsQuery = useCredits(tier, connected && warm);
  // ONE current-window analytics read: chart series and stat totals are both
  // derived from it (the series is the `total_usage` column of the same
  // response), instead of two overlapping polls per tick.
  const overviewQuery = useOverviewAnalytics(tier, range, analyticsEnabled);
  // Carry the window with the data. While a range switch is in flight,
  // `overviewQuery.data` is the *previous* window's payload served as
  // placeholder data, but `overviewQuery.timeRange` is already the new
  // window — and the hook rebuilds the series against the new grid, so
  // `fillTimeBuckets` clamps ~23 days of out-of-window buckets into the new
  // first bucket: a fabricated spike, peak and total. Freezing the last
  // settled `{data, timeRange}` pair and rendering that pair (on its own
  // axis, under its own label) while placeholder data is served keeps every
  // figure describing the window it was actually read over.
  // Render-phase adjustment (the `useNowBucket` pattern): a settled payload
  // re-freezes the pair before the commit that renders it, so a later
  // placeholder render already holds the previous window.
  const [frozenOverview, setFrozenOverview] = useState<{
    data: OverviewAnalyticsData;
    timeRange: TimeRange;
  } | null>(null);
  if (
    !overviewQuery.isPlaceholderData &&
    overviewQuery.data &&
    frozenOverview?.data !== overviewQuery.data
  ) {
    setFrozenOverview({
      data: overviewQuery.data,
      timeRange: overviewQuery.timeRange,
    });
  }
  const displayedFrozenOverview = overviewQuery.isPlaceholderData ? frozenOverview : null;
  const displayedOverviewData = displayedFrozenOverview?.data ?? overviewQuery.data;
  // `timeRange` below is the *displayed* window (the frozen pair's, while a
  // switch is in flight) and is what render labels read. Queries are still
  // issued for the *requested* window (`overviewQuery.timeRange`), so a
  // switch fetches the new period instead of re-asking for the frozen one.
  const requestedTimeRange = overviewQuery.timeRange;
  const timeRange = displayedFrozenOverview?.timeRange ?? requestedTimeRange;
  const previous = useMemo(() => previousPeriod(requestedTimeRange), [requestedTimeRange]);
  const previousQuery = useAnalytics({
    tier,
    range,
    // An explicit window, not a filter: the comparison period is genuinely a
    // different window, and it has to be requested as one.
    timeRange: previous,
    metrics: [...OVERVIEW_STAT_METRICS],
    enabled: analyticsEnabled,
  });
  const modelsQuery = useAnalytics({
    tier,
    range,
    timeRange: requestedTimeRange,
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
  // Hoisted once for the ranking's leading logos: one map build for the list
  // instead of one provider-icons subscription per row.
  const providerIcons = useProviderIcons();

  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);
  const onRefresh = useCallback(async () => {
    // Re-entry guard: repeat pulls/Try-again taps cannot stack probes.
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setManualRefreshing(true);
    try {
      // `verify()` is itself a `GET /key`, and the store writes its answer under
      // `keyQuery`'s cache entry, so the key query is not refetched here too.
      // Observer refetch() bypasses `enabled`, so each refetch is gated on the
      // same predicate that enables its query — a regular key must not fire
      // management-only requests the server will necessarily reject.
      const tasks: Promise<unknown>[] = [verify()];
      if (connected && warm && canBalance) tasks.push(creditsQuery.refetch());
      if (analyticsEnabled) {
        tasks.push(overviewQuery.refetch(), previousQuery.refetch(), modelsQuery.refetch());
      }
      await settleOrPaused(queryClient, tasks);
    } finally {
      refreshInFlightRef.current = false;
      setManualRefreshing(false);
    }
  }, [
    queryClient,
    verify,
    connected,
    warm,
    canBalance,
    analyticsEnabled,
    creditsQuery,
    overviewQuery,
    previousQuery,
    modelsQuery,
  ]);

  // `previousQuery` is in the refresh set and in this flag. It drives the
  // period-over-period deltas, so leaving it out meant a pull-to-refresh
  // updated the current period's numbers while the "vs previous period"
  // underneath them kept their 5-minute-stale values — a delta computed
  // against a window the user had just explicitly asked to be re-read.
  //
  // A *re*-read, not a first read: with skeletons on screen there is nothing
  // to re-read, and the native pull spinner plus the refresh line over a
  // skeleton announced a refresh of data that had never loaded.
  const refreshing = [keyQuery, creditsQuery, overviewQuery, previousQuery, modelsQuery].some(
    (query) => query.isFetching && query.data !== undefined && !query.isPlaceholderData
  );
  // Manual pulls (and the credential probe they await) stay visible even
  // when no enabled query has data yet — notably the regular-key tier.
  const refreshBusy = manualRefreshing || refreshing;

  const series = displayedOverviewData?.series ?? null;

  const stats = useMemo(
    () => (displayedOverviewData ? summarizeRows(displayedOverviewData.adaptedRows) : null),
    [displayedOverviewData]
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

  // Requests happened and every one was free: the honest zero-spend state.
  // The money figures demote and tokens take the chart's display slot.
  const spendFreeStats = stats?.spendFree ? stats : null;

  const topModelsRaw = useMemo(
    () =>
      modelsQuery.data
        ? buildRanked(adaptRows(modelsQuery.data.rows), {
            dimension: MODEL_DIMENSION,
            valueColumn: COST_COLUMN,
            limit: MODEL_LIMIT,
            // At a zero grand total every cost ties, so the tie-break is what
            // decides the order: rank by tokens and say so, rather than by
            // insertion order while claiming to be ranked by spend.
            tieBreak: 'tokens',
          })
        : [],
    [modelsQuery.data]
  );

  /**
   * The ranking's grand total is zero (or absent): there is no spend share to
   * show, so the bars re-value onto tokens — the figure the ranking is
   * actually ordered by — instead of printing `$0.00 · 0%` down the list.
   */
  const zeroSpendRanking = topModelsRaw.length > 0 && topModelsRaw[0]?.hasShare === false;
  const topModels = useMemo(
    () =>
      zeroSpendRanking
        ? topModelsRaw.map((item) => ({ ...item, value: item.tokens }))
        : topModelsRaw,
    [topModelsRaw, zeroSpendRanking]
  );

  const keyUsage = useMemo(
    () => summarizeKeyUsage(keyUsageInput(keyQuery.data ?? null)),
    [keyQuery.data]
  );
  const balance = useMemo(() => summarizeBalance(creditsQuery.data ?? null), [creditsQuery.data]);

  const totalTokens = stats ? stats.promptTokens + stats.completionTokens : null;
  const previousTotalTokens = previousStats
    ? previousStats.promptTokens + previousStats.completionTokens
    : null;

  // A delta is only meaningful between a coherent pair: both windows settled,
  // or both still serving the previous pair as placeholder data. Exactly one
  // side placeholder means the two windows belong to different range
  // selections, and their difference describes neither.
  const deltaPairCoherent = overviewQuery.isPlaceholderData === previousQuery.isPlaceholderData;
  // Volume deltas are neutral facts (tone="neutral" at the Stat); semantic
  // colour is reserved for cost per request, the one delta with a worth.
  const requestsDelta = deltaForStat(
    deltaPairCoherent && stats && previousStats
      ? boundedDelta(stats.requests, previousStats.requests, { minBase: MIN_REQUESTS_BASE })
      : NO_DELTA,
    (previous) => `${formatInteger(previous)} requests`
  );
  const tokensDelta = deltaForStat(
    deltaPairCoherent &&
      stats &&
      previousStats &&
      totalTokens !== null &&
      previousTotalTokens !== null
      ? boundedDelta(totalTokens, previousTotalTokens, { minBase: MIN_TOKENS_BASE })
      : NO_DELTA,
    (previous) => `${formatTokens(previous)} tok`
  );
  const costPerRequestDelta = deltaForStat(
    deltaPairCoherent && stats?.costPerRequest != null && previousStats?.costPerRequest != null
      ? boundedDelta(stats.costPerRequest, previousStats.costPerRequest)
      : NO_DELTA,
    (previous) => formatMoney(previous)
  );

  // The free-model quota as a fraction used, for the same mini-meter the
  // spend cap gets — two quotas should not speak two visual languages.
  const freeModelUsedFraction =
    keyUsage.freeModelLimit !== null &&
    keyUsage.freeModelLimit > 0 &&
    keyUsage.freeModelRemaining !== null
      ? Math.min(1, Math.max(0, 1 - keyUsage.freeModelRemaining / keyUsage.freeModelLimit))
      : null;

  // The Key limits header repeats the lifetime figure; when it equals the
  // widest period figure printed directly below it, it says the same number
  // twice in one card.
  const showKeyUsageFigure = !(keyUsage.monthly !== null && keyUsage.usage === keyUsage.monthly);
  const keyTrioAllZero = keyUsage.daily === 0 && keyUsage.weekly === 0 && keyUsage.monthly === 0;

  // Range switches keep the previous window on screen. A container `busy`
  // state is dropped by AT (Android maps only selected/disabled/checked; a
  // non-accessible iOS View surfaces nothing), so announce the transition
  // outright, once per flip (models-search pattern).
  const wasSwitchingRef = useRef(overviewQuery.isPlaceholderData);
  useEffect(() => {
    const wasSwitching = wasSwitchingRef.current;
    wasSwitchingRef.current = overviewQuery.isPlaceholderData;
    if (!wasSwitching && overviewQuery.isPlaceholderData) {
      announce('Showing previous window while the new range loads');
    } else if (wasSwitching && !overviewQuery.isPlaceholderData) {
      announce(`Now showing ${timeRange.label}`);
    }
  }, [overviewQuery.isPlaceholderData, timeRange.label]);

  const freshness = useMemo(() => {
    const stamps = [
      keyQuery.dataUpdatedAt,
      creditsQuery.dataUpdatedAt,
      overviewQuery.dataUpdatedAt,
      modelsQuery.dataUpdatedAt,
    ].filter((value): value is number => typeof value === 'number' && value > 0);
    return stamps.length > 0 ? Math.max(...stamps) : null;
  }, [
    keyQuery.dataUpdatedAt,
    creditsQuery.dataUpdatedAt,
    overviewQuery.dataUpdatedAt,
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
    const failed = [previousQuery, keyQuery, creditsQuery, overviewQuery, modelsQuery].find(
      (query) => query.error !== null && query.data !== undefined
    );
    return failed?.error ? toApiError(failed.error) : null;
  }, [previousQuery, keyQuery, creditsQuery, overviewQuery, modelsQuery]);

  /**
   * Total first-load failure: every enabled read errored and nothing is
   * cached. One screen-level ErrorState replaces the stack of identical
   * per-section ones; pull-to-refresh (already wired) is the one remedy.
   */
  const failureSet = [
    keyQuery,
    ...(canBalance ? [creditsQuery] : []),
    ...(canAnalytics ? [overviewQuery, previousQuery, modelsQuery] : []),
  ];
  const totalFailure =
    connected &&
    failureSet.length > 0 &&
    failureSet.every((query) => query.data === undefined && query.error !== null);
  const totalFailureError = totalFailure
    ? (() => {
        const failed = failureSet.find((query) => query.error !== null);
        return failed?.error ? toApiError(failed.error) : null;
      })()
    : null;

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

  const isModelPressable = useCallback(
    (item: RankedItem) => item.key !== '__other__' && item.key.includes('/'),
    []
  );

  const renderModelLeading = useCallback(
    (item: RankedItem) => {
      if (item.key === '__other__' || !item.key.includes('/')) return null;
      const vendor = item.key.split('/')[0];
      return vendor ? <VendorLogo vendor={vendor} size={20} icons={providerIcons} /> : null;
    },
    [providerIcons]
  );

  /* ------------------------------------------------------ no credential -- */

  if (!hydrated) {
    return (
      <Screen testID="overview-checking" contentStyle={FILL}>
        <OverviewSkeleton />
      </Screen>
    );
  }

  if (status === 'disconnected' || status === 'invalid') {
    return (
      <Screen testID="overview-connect-prompt" contentStyle={FILL}>
        <ScreenTitle title="Overview" />
        <View style={{ flex: 1, justifyContent: 'center', paddingBottom: theme.spacing.huge }}>
          <EmptyState
            title={status === 'invalid' ? 'That key was rejected' : 'No API key connected'}
            body={
              status === 'invalid'
                ? 'OpenRouter did not accept the stored key, so there is nothing to report. Connect a different key to continue.'
                : 'OpenRouter has no way to tell this app who you are until it has a key. Connect an OpenRouter API key and this screen becomes your balance, your burn rate and your top models. You can browse the public model catalog without one.'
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
          */}
          <Button
            label="Connect a key"
            block
            style={{ marginTop: theme.spacing.xl }}
            onPress={() => {
              router.push('/connect');
            }}
          />
          <Button
            label="Browse models first"
            variant="ghost"
            block
            style={{ marginTop: theme.spacing.md }}
            onPress={() => {
              router.replace('/(tabs)/models');
            }}
          />
        </View>
      </Screen>
    );
  }

  // A stored key that has not been checked yet. Nothing on this screen may be
  // shown before the tier is known, because every section below is gated on it.
  if (!connected) {
    if (credentialError) {
      return (
        <Screen
          testID="overview-checking"
          contentStyle={FILL}
          onRefresh={onRefresh}
          refreshing={refreshBusy}
        >
          <ErrorState error={credentialError} onRetry={onRefresh} busy={refreshBusy} />
        </Screen>
      );
    }
    return (
      <Screen testID="overview-checking" contentStyle={FILL}>
        <OverviewSkeleton />
      </Screen>
    );
  }

  /* ------------------------------------------------------------- screen -- */

  /**
   * Whether the window that was asked about came back empty.
   *
   * Read from the **series this section renders**, not from `stats.isEmpty`.
   * `hasNonZero` is the honest test: every bucket zero means nothing was
   * billed, while an all-negative (refund) window is real activity.
   */
  const seriesEmpty = series !== null && !series.hasNonZero;

  // Series, stats and top models all empty together is one fact (an empty
  // window), so it renders as one panel instead of three stacked empties.
  const analyticsAllEmpty =
    canAnalytics &&
    displayedOverviewData !== undefined &&
    seriesEmpty &&
    stats?.isEmpty === true &&
    modelsQuery.data !== undefined &&
    topModelsRaw.length === 0;

  const creditsSettled = creditsQuery.data !== undefined;
  const keySettled = keyQuery.data !== undefined;
  const overviewSettled = displayedOverviewData !== undefined;
  const modelsSettled = modelsQuery.data !== undefined;

  // A range change keeps the previous window's rows on screen (see
  // `keepSameAccountData`) and the new ones replace them in one commit. While
  // that is pending the analytics sections are NOT dimmed — an opacity crush
  // over the whole section takes every figure in it under readable contrast
  // (a11y-platform#8). Instead, mirroring Usage: each stale section says
  // "Showing previous window" in words, the range switch is announced via
  // `announce()` (a container `busy` state is never exposed by AT), and only
  // the chart's own Svg fill is muted (its `color` below).
  // Per-query, matching each section's note: a section is busy only while
  // *its own* query is serving the previous window, not while a sibling
  // query happens to be stale.
  const overviewSwitching = overviewQuery.isPlaceholderData;

  // The capabilities this credential is missing, for the one combined gate
  // after Key limits: a regular key lacks both, a Management key neither.
  const missingCapabilities = [
    ...(canBalance ? [] : (['credits.balance'] as const)),
    ...(canAnalytics ? [] : (['analytics.query'] as const)),
  ];

  // Label the chart from the buckets actually plotted: the first and last
  // retained points, never the (exclusive) range end, which claims a day of
  // data that was never queried.
  const firstPoint = series?.points[0];
  const lastPoint = series?.points.at(-1);
  const chartRangeLabel =
    firstPoint && lastPoint
      ? formatPointRangeLabel(firstPoint.t, lastPoint.t, series?.granularity)
      : null;

  const peak = series ? peakPoint(series) : null;
  const chartAccessibilityLabel =
    series && peak
      ? `Spend over time. ${formatMoney(series.windowTotal)} total${series.trimmedPartialBucket && series.trimmedBucketValue !== 0 ? ` including the current ${series.granularity === 'week' ? 'week' : series.granularity === 'hour' ? 'hour' : 'partial period'} to date` : ''}. Peak ${formatMoney(peak.v)} on ${formatDayLabel(new Date(peak.t))}. ${describeShape(series)}. Trending ${trendDirection(series)}.`
      : undefined;

  const openSetLimit = () => openExternal(KEYS_URL);
  const openCredits = () => openExternal(CREDITS_URL);

  // The one-tap remedy for an empty window, offered where the empty panel is
  // — not at the Segmented the reader has already scrolled past.
  const showLast90DaysAction =
    range !== '90d' ? (
      <Button
        label="Show last 90 days"
        variant="secondary"
        size="sm"
        onPress={() => handleRangeChange('90d')}
      />
    ) : undefined;

  const headerNode = (
    <View style={{ gap: theme.spacing.md }}>
      <ScreenTitle title="Overview" />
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
          onChange={handleRangeChange}
          accessibilityLabel="Reporting period"
        />
      ) : null}
      {/* The one place the window is stated in words: this line. Section
          titles and chart captions no longer restate it. */}
      <FreshnessNote
        timestamp={freshness}
        suffix={canAnalytics ? ` · ${timeRange.label}` : ''}
        error={staleError}
      />
    </View>
  );

  if (
    !online &&
    creditsQuery.data === undefined &&
    keyQuery.data === undefined &&
    overviewQuery.data === undefined
  ) {
    return (
      <Screen onRefresh={onRefresh} refreshing={refreshBusy} testID="overview-screen">
        {headerNode}
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={onRefresh}
          busy={refreshBusy}
          style={STATE}
        />
      </Screen>
    );
  }

  if (totalFailureError) {
    return (
      <Screen
        onRefresh={onRefresh}
        refreshing={refreshBusy}
        refreshTitle={freshness === null ? undefined : formatLastUpdated(freshness)}
        testID="overview-screen"
      >
        {headerNode}
        <ErrorState
          error={totalFailureError}
          onRetry={onRefresh}
          style={STATE}
          busy={refreshBusy}
        />
      </Screen>
    );
  }

  return (
    <Screen
      onRefresh={onRefresh}
      refreshing={refreshBusy}
      // §6.9: the `RefreshControl`'s title states the data's age, so a pull
      // that has not resolved yet still tells the user what they are looking at.
      // `null` leaves the title unset rather than asserting an age nobody has.
      refreshTitle={freshness === null ? undefined : formatLastUpdated(freshness)}
      testID="overview-screen"
    >
      {headerNode}

      {/* ------------------------------------------------------------ hero */}
      <Section>
        <SectionHeader title={canBalance ? 'Left' : 'This key'} />
        {canBalance ? (
          !creditsSettled ? (
            creditsQuery.isPending || !creditsQuery.error ? (
              <SkeletonPulse>
                <Skeleton height={44} width="55%" />
              </SkeletonPulse>
            ) : (
              <ErrorState
                compact
                style={STATE}
                error={toApiError(creditsQuery.error)}
                onRetry={() => void creditsQuery.refetch()}
                busy={creditsQuery.isFetching}
              />
            )
          ) : balance.isExhausted ? (
            <View style={{ gap: theme.spacing.sm }}>
              <Text
                variant="display"
                accessibilityLabel={`${formatExact(balance.remaining, { bare: false, withUnit: true })} left`}
              >
                {formatMoney(balance.remaining)}
              </Text>
              <Text variant="captionStrong" tone="primary">
                {`${formatMoney(balance.used, { compact: false })} of ${formatMoney(balance.purchased, { compact: false })} used`}
              </Text>
              <Text variant="micro" tone="tertiary">
                Credits used
              </Text>
              {balance.overageUsd !== null && balance.overageUsd > 0 ? (
                <Text variant="captionStrong" tone="danger">
                  {`${formatMoney(balance.overageUsd)} over purchased credits`}
                </Text>
              ) : null}
              {/*
                Fed the *unclamped* ratio: exactly-exhausted fills the track,
                over-limit adds the overflow segment beyond it. Danger red is
                reserved for the overage itself; exactly-exhausted is
                warning, and the two now differ in words, not just in tone.
              */}
              <ProgressMeter
                value={balance.utilisationUnclamped}
                tone={balance.isOver ? 'danger' : 'warning'}
                accessibilityLabel="Credits used"
              />
              <RemedyRow
                label="Add credits at openrouter.ai/settings/credits"
                hint="Opens openrouter.ai in your browser; this app has no purchase flow"
                onPress={openCredits}
              />
            </View>
          ) : balance.purchased === 0 && balance.used === 0 ? (
            // Reported zeros (not nulls): nothing was ever purchased, so
            // "$0.00 of $0.00 used" over an empty meter would read as an
            // exhausted balance. Say the actual state instead, and point at
            // the free-model allowance in Key limits below.
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="captionStrong" tone="primary">
                No credits purchased
              </Text>
              <Text variant="caption" tone="tertiary">
                {keyUsage.freeModelLimit !== null
                  ? `Free models draw on a daily allowance of ${formatInteger(keyUsage.freeModelLimit)} requests — see Key limits below.`
                  : 'Free models draw on a daily allowance — see Key limits below.'}
              </Text>
              <RemedyRow
                label="Add credits at openrouter.ai/settings/credits"
                hint="Opens openrouter.ai in your browser; this app has no purchase flow"
                onPress={openCredits}
              />
            </View>
          ) : (
            <View style={{ gap: theme.spacing.sm }}>
              <MoneyDisplay
                amount={balance.remaining}
                caption={
                  balance.used !== null && balance.purchased !== null
                    ? `${formatMoney(balance.used, { compact: false })} of ${formatMoney(balance.purchased, { compact: false })} used`
                    : undefined
                }
              />
              <ProgressMeter
                value={balance.utilisation}
                tone={consumptionTone(balance.utilisationUnclamped)}
                caption="Credits used"
              />
            </View>
          )
        ) : !keySettled ? (
          keyQuery.isPending || !keyQuery.error ? (
            <SkeletonPulse>
              <Skeleton height={44} width="55%" />
            </SkeletonPulse>
          ) : (
            <ErrorState
              compact
              style={STATE}
              error={toApiError(keyQuery.error)}
              onRetry={() => void keyQuery.refetch()}
              busy={keyQuery.isFetching}
            />
          )
        ) : (
          <View style={{ gap: theme.spacing.sm }}>
            <MoneyDisplay
              amount={keyUsage.usage}
              caption="Spend on this key — not your account balance"
            />
          </View>
        )}
      </Section>

      {/* ------------------------------------------------- spend over time */}
      {canAnalytics ? (
        analyticsAllEmpty ? (
          <Section>
            <SectionHeader title="Spend over time" />
            <Surface level="base" padding={theme.spacing.lg}>
              <EmptyState
                compact
                icon="usage"
                style={STATE}
                title="No activity in this window"
                body="Nothing was recorded in this window."
                action={showLast90DaysAction}
              />
            </Surface>
          </Section>
        ) : (
          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader title="Spend over time" />
              {overviewQuery.isPlaceholderData ? <PreviousWindowNote /> : null}
              {!overviewSettled ? (
                overviewQuery.isPending ? (
                  <SkeletonPulse style={{ gap: theme.spacing.md }}>
                    <SkeletonChart height={190} />
                    <Skeleton width="70%" height={13} />
                  </SkeletonPulse>
                ) : overviewQuery.error ? (
                  // The chart section owns this read's failure. The stats
                  // section below renders nothing in this state rather than a
                  // second copy of the same error. A *background* refetch
                  // failure is not this case — retained data stays plotted and
                  // the freshness line above reports the read as stale.
                  <ErrorState
                    compact
                    style={STATE}
                    error={toApiError(overviewQuery.error)}
                    onRetry={() => {
                      void overviewQuery.refetch();
                      void previousQuery.refetch();
                    }}
                    busy={overviewQuery.isFetching || previousQuery.isFetching}
                  />
                ) : null
              ) : series === null ? null : seriesEmpty ? (
                spendFreeStats ? (
                  // Free but active: the spend chart is legitimately blank, so
                  // the well promotes tokens to the display slot and says the
                  // one honest zero-spend sentence, instead of a prose wall
                  // about why nothing was billed.
                  <Surface
                    level="base"
                    padding={theme.spacing.lg}
                    style={{ gap: theme.spacing.xs }}
                  >
                    <Text variant="overline" tone="tertiary">
                      Tokens
                    </Text>
                    <Text
                      variant="display"
                      accessibilityLabel={`${formatInteger(spendFreeStats.promptTokens + spendFreeStats.completionTokens)} tokens`}
                    >
                      {formatTokens(spendFreeStats.promptTokens + spendFreeStats.completionTokens)}
                    </Text>
                    <Text variant="captionStrong" tone="secondary">
                      All requests free in this window
                    </Text>
                    <Text variant="caption" tone="tertiary">
                      {`${formatInteger(spendFreeStats.requests)} requests · ${formatMoney(spendFreeStats.totalCost)} spend`}
                    </Text>
                    {chartRangeLabel ? (
                      <Text variant="micro" tone="tertiary">
                        {chartRangeLabel}
                      </Text>
                    ) : null}
                  </Surface>
                ) : (
                  <Surface level="base" padding={theme.spacing.lg}>
                    <EmptyState
                      compact
                      icon="usage"
                      style={STATE}
                      title="No spend recorded"
                      body="Nothing was billed in this window."
                      action={showLast90DaysAction}
                    />
                  </Surface>
                )
              ) : (
                <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.sm }}>
                  <TimeSeriesChart
                    timestamps={chartTimestamps}
                    values={chartValues}
                    granularity={series.granularity}
                    valueKind="money"
                    height={190}
                    accessibilityLabel={chartAccessibilityLabel}
                    color={overviewSwitching ? theme.colors.textTertiary : undefined}
                  />
                  <Text variant="caption" tone="tertiary">
                    {[
                      `${formatMoney(series.windowTotal)} total`,
                      describeShape(series),
                      `~${formatMoney(dailyMean(series))}/day`,
                    ].join(' · ')}
                  </Text>
                  {chartRangeLabel ? (
                    <Text variant="micro" tone="tertiary">
                      {chartRangeLabel}
                    </Text>
                  ) : null}
                  {series.trimmedPartialBucket && series.trimmedBucketValue !== 0 ? (
                    <Text variant="micro" tone="tertiary">
                      {series.granularity === 'week'
                        ? 'Incl. current week to date — chart shows completed weeks.'
                        : series.granularity === 'hour'
                          ? 'Incl. current hour — chart shows completed hours.'
                          : 'Incl. current partial period — chart shows completed periods.'}
                    </Text>
                  ) : null}
                </Surface>
              )}
            </View>
          </Section>
        )
      ) : null}

      {/* -------------------------------------------------------- stat row */}
      {canAnalytics && !analyticsAllEmpty && (overviewSettled || overviewQuery.isPending) ? (
        <Section>
          <View style={{ gap: theme.spacing.md }}>
            <SectionHeader title="This period" />
            {overviewQuery.isPlaceholderData ? <PreviousWindowNote /> : null}
            {!overviewSettled ? (
              // Pending: skeleton. Failed with nothing cached: the chart
              // section above owns the one ErrorState for this shared read, so
              // this section stays quiet instead of shouting the same sentence.
              overviewQuery.isPending ? (
                <SkeletonStats count={4} />
              ) : null
            ) : stats === null ? null : (
              <Surface level="base" padding={theme.spacing.lg}>
                <View style={[styles.grid, { gap: theme.spacing.lg }]}>
                  <Stat
                    label="Requests"
                    value={formatInteger(stats.requests)}
                    delta={requestsDelta.delta}
                    deltaTone="neutral"
                    detail={requestsDelta.detail}
                    style={styles.cell}
                  />
                  <Stat
                    label="Tokens"
                    value={formatTokens(totalTokens)}
                    delta={tokensDelta.delta}
                    deltaTone="neutral"
                    detail={tokensDelta.detail}
                    style={styles.cell}
                  />
                  <Stat
                    label="Cost per request"
                    value={formatMoney(stats.costPerRequest)}
                    delta={costPerRequestDelta.delta}
                    deltaTone="semantic"
                    higherIsBetter={false}
                    detail={
                      costPerRequestDelta.detail ??
                      (stats.spendFree ? 'All requests free' : undefined)
                    }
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
                {displayedOverviewData?.truncated ? <TruncationNote /> : null}
              </Surface>
            )}
          </View>
        </Section>
      ) : null}

      {/* ------------------------------------------------------ key limits */}
      {/* Not "This key": for a regular credential the hero above is already
          titled "This key" and already shows this same spend figure, and two
          sections with one name and one number is a screen arguing with
          itself. This one is about the cap. */}
      <Section>
        <SectionHeader title="Key limits" />
        {!keySettled ? (
          keyQuery.isPending || !keyQuery.error ? (
            <SkeletonPulse>
              <Skeleton width="100%" height={64} radius={theme.radius.md} />
            </SkeletonPulse>
          ) : (
            <ErrorState
              compact
              style={STATE}
              error={toApiError(keyQuery.error)}
              onRetry={() => void keyQuery.refetch()}
              busy={keyQuery.isFetching}
            />
          )
        ) : (
          <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
            <View style={styles.spread}>
              <Text variant="bodyStrong" numberOfLines={1} style={styles.spreadText}>
                {keyLabel ?? 'Connected key'}
              </Text>
              {showKeyUsageFigure ? (
                <Text variant="callout" tone="secondary" tabular>
                  {formatMoney(keyUsage.usage)}
                </Text>
              ) : null}
            </View>

            {keyUsage.isUncapped ? (
              <>
                {/* The warning is a short labelled chip line with a neutral
                    body — never a paragraph of amber text competing with the
                    remedy link below it. */}
                <View style={styles.chipLine}>
                  <Icon name="warning" size={16} tone="warning" />
                  <Chip label="No spend cap" tone="warning" />
                </View>
                <Text variant="caption" tone="secondary">
                  A runaway loop bills the account until you notice.
                </Text>
                {/* No track for "no limit": an empty meter reads as broken,
                    and the tone never showed at 0% width. Label + "No
                    limit" is the whole statement. */}
                <ProgressMeter value={null} caption="Spend cap" noLimit />
                <RemedyRow
                  label="Set a limit at openrouter.ai/settings/keys"
                  onPress={openSetLimit}
                />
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
                different quantity from the spend cap above, so it gets the
                same mini-meter treatment rather than a second visual
                language for the same kind of quantity. */}
            {keyUsage.freeModelLimit !== null ? (
              freeModelUsedFraction !== null ? (
                <View style={{ gap: theme.spacing.xs }}>
                  <ProgressMeter
                    value={freeModelUsedFraction}
                    tone="accent"
                    caption="Free-model requests today"
                  />
                  <Text variant="caption" tone="secondary" tabular>
                    {keyUsage.freeModelRemaining !== null
                      ? `${formatInteger(keyUsage.freeModelRemaining)} of ${formatInteger(
                          keyUsage.freeModelLimit
                        )} left`
                      : formatInteger(keyUsage.freeModelLimit)}
                  </Text>
                  <Text variant="micro" tone="tertiary">
                    {keyUsage.isFreeTier
                      ? 'Free models draw on this daily allowance instead of your credits.'
                      : 'Free models draw on a separate daily allowance, not on the spend cap above.'}
                  </Text>
                </View>
              ) : (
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
              )
            ) : null}

            {keyTrioAllZero ? (
              <Text variant="caption" tone="secondary">
                No spend today, this week or this month
              </Text>
            ) : (
              <View style={styles.keyStats}>
                <Stat
                  label="Today"
                  detail="UTC day"
                  value={formatMoney(keyUsage.daily)}
                  align="left"
                  style={styles.keyStat}
                />
                <Stat
                  label="This week"
                  detail="UTC week"
                  value={formatMoney(keyUsage.weekly)}
                  align="left"
                  style={styles.keyStat}
                />
                <Stat
                  label="This month"
                  detail="UTC month"
                  value={formatMoney(keyUsage.monthly)}
                  align="left"
                  style={styles.keyStat}
                />
              </View>
            )}
          </Surface>
        )}
      </Section>

      {/* One combined gate, after the content a regular key *can* use — not
          two stacked before it. When both capabilities are missing (the
          regular key) it lists each one's title/body in the one card, with
          the one docs link and the one Create/Paste row; when only one is
          missing it is that capability's single gate. */}
      {missingCapabilities.length > 0 ? (
        <Section>
          <ManagementGate capability={missingCapabilities} />
        </Section>
      ) : null}

      {/* ------------------------------------------------------ top models */}
      {canAnalytics && !analyticsAllEmpty ? (
        <Section>
          <View style={{ gap: theme.spacing.md }}>
            <SectionHeader title="Top models" />
            {modelsQuery.isPlaceholderData ? <PreviousWindowNote /> : null}
            {!modelsSettled ? (
              modelsQuery.isPending ? (
                <SkeletonPulse style={{ gap: theme.spacing.md }}>
                  <Skeleton width="80%" height={13} />
                  <Skeleton width="65%" height={13} />
                  <Skeleton width="70%" height={13} />
                </SkeletonPulse>
              ) : modelsQuery.error ? (
                <ErrorState
                  compact
                  style={STATE}
                  error={toApiError(modelsQuery.error)}
                  onRetry={() => void modelsQuery.refetch()}
                  busy={modelsQuery.isFetching}
                />
              ) : null
            ) : topModelsRaw.length === 0 ? (
              <Text variant="caption" tone="secondary">
                No models recorded in this window.
              </Text>
            ) : (
              <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
                {zeroSpendRanking ? (
                  <Text variant="caption" tone="tertiary">
                    Ranked by tokens — no spend in this window
                  </Text>
                ) : null}
                <RankedBars
                  items={topModels}
                  formatValue={
                    zeroSpendRanking
                      ? (value) => formatTokens(value)
                      : (value) => formatMoney(value)
                  }
                  formatDetail={(item) => {
                    if (zeroSpendRanking) return `${formatInteger(item.requestCount)} req`;
                    if (item.key === '__other__') return `${formatTokens(item.tokens)} tok`;
                    return item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined;
                  }}
                  onPressItem={openModel}
                  isItemPressable={isModelPressable}
                  leading={renderModelLeading}
                  maxRows={MODEL_LIMIT + 1}
                  accessibilityLabel="Top models"
                />
                {modelsQuery.data?.truncated ? <TruncationNote /> : null}
              </Surface>
            )}
          </View>
        </Section>
      ) : null}
    </Screen>
  );
}

/**
 * The one remedy-row pattern (set a limit, add credits): a sunken pressable
 * row with a focused outline, pressed fill and an RTL-mirrored chevron.
 */
function RemedyRow({
  label,
  onPress,
  hint = 'Opens openrouter.ai in your browser',
}: {
  label: string;
  onPress: () => void;
  hint?: string;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={label}
      accessibilityHint={hint}
      onPress={onPress}
      style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
        styles.remedyRow,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
        {
          minHeight: MIN_TOUCH_TARGET,
          borderRadius: theme.radius.md,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: theme.spacing.xs,
          backgroundColor: pressed ? theme.colors.surfacePressed : theme.colors.surfaceSunken,
        },
      ]}
    >
      <Text variant="captionStrong" tone="accent" numberOfLines={2} style={styles.remedyText}>
        {label}
      </Text>
      <View style={{ transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }] }}>
        <Icon name="chevron" size={16} tone="tertiary" />
      </View>
    </Pressable>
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
  // Container-only gap (set from the theme at the call site); cells flex at
  // 47% so two columns survive to ~280dp and one column wraps gracefully
  // below that, with no per-cell margin double-counting the row rhythm.
  cell: { flexBasis: '47%', flexGrow: 1, minWidth: 0 },
  spread: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  // Logical, not physical: in RTL the label sits at the inline-start edge,
  // so a physical right margin would become outer-edge space and the gutter
  // between label and figure would collapse.
  spreadText: { flexShrink: 1, marginEnd: 12 },
  chipLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  remedyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  remedyText: { flexShrink: 1 },
  // `gap` matches Spacing.sm. `flexBasis` + `flexGrow` rather than a fixed
  // third: three money figures at 96dp need 312px against a 296px inner
  // width at 360dp, orphaning the third stat onto its own row. At 88dp the
  // trio (288px) fits one row at 360dp and wraps gracefully below ~340dp.
  keyStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  keyStat: { flexGrow: 1, flexBasis: 88, minWidth: 0 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 12 },
  noteText: { flex: 1 },
});
