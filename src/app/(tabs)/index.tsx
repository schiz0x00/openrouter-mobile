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

import { useIsFocused, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, findNodeHandle, Pressable, StyleSheet, View } from 'react-native';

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
  Notice,
  isOfflinePending,
  ProgressMeter,
  Screen,
  ScreenTitle,
  Section,
  SectionHeader,
  Segmented,
  Skeleton,
  SkeletonChart,
  SkeletonPulse,
  SkeletonBars,
  SkeletonStats,
  Stat,
  Surface,
  Text,
} from '../../components/ui';
import { NO_KEY_HEADLINES } from '../../components/ui/States';
import { RowChevron } from '../../components/ui/Icon';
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
import { adaptRows, DIMENSIONS, METRICS, readNumber } from '../../lib/analytics/rows';
import {
  boundedDelta,
  buildRanked,
  describeShape,
  peakPoint,
  peakTieCount,
  trendDirection,
  trendWord,
  type BoundedDelta,
  type RankedItem,
} from '../../lib/analytics/series';
import { summarizeBalance, summarizeKeyUsage, summarizeRows } from '../../lib/analytics/summary';
import { CREDITS_URL, KEYS_URL } from '../../lib/api/capabilities';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import type { KeyInfo } from '../../lib/api/schemas';
import { openExternal } from '../../lib/external';
import {
  RANGE_OPTIONS,
  formatBucketLabel,
  formatLastUpdated,
  formatTimestamp,
  formatPointRangeLabel,
  type RangeKey,
  type TimeRange,
} from '../../lib/format/dates';
import { formatInteger, formatMoney, formatPercent, formatTokens } from '../../lib/format/numbers';
import {
  useCan,
  useCredentialEpoch,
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
  // SectionHeaders stay OUTSIDE every pulse: an accessible pulse groups its
  // descendants into one stop and swallows descendant headings, so wrapping
  // the page in a single pulse made heading navigation skip all five
  // headings. The title block's pulse is the one labelled stop ("Loading
  // overview"); each section body pulses silently (`null`) behind its
  // always-reachable heading.
  return (
    <View style={{ gap: theme.spacing.xl }}>
      <SkeletonPulse accessibilityLabel="Loading overview" style={{ gap: theme.spacing.md }}>
        <Skeleton width="42%" height={30} />
        <Skeleton width="100%" height={44} radius={theme.radius.sm} />
        <Skeleton width="60%" height={13} />
      </SkeletonPulse>

      <Section>
        <SectionHeader title="Left" />
        <SkeletonPulse accessibilityLabel={null} style={{ gap: theme.spacing.md }}>
          <Skeleton height={44} width="55%" />
          <Skeleton height={18} width="70%" />
        </SkeletonPulse>
      </Section>

      <Section>
        <SectionHeader title="Spend over time" />
        <SkeletonPulse accessibilityLabel={null} style={{ gap: theme.spacing.md }}>
          <SkeletonChart height={190} />
          <Skeleton width="70%" height={13} />
        </SkeletonPulse>
      </Section>

      <Section>
        <SectionHeader title="This period" />
        <SkeletonStats count={4} wrap accessibilityLabel={null} />
      </Section>

      <Section>
        <SectionHeader title="Key limits" />
        <SkeletonPulse accessibilityLabel={null} style={{ gap: theme.spacing.md }}>
          <Skeleton width="55%" height={18} />
          <Skeleton width="100%" height={8} radius={theme.radius.md} />
          <Skeleton width="70%" height={13} />
          <Skeleton width="100%" height={8} radius={theme.radius.md} />
          <Skeleton width="60%" height={13} />
          <Skeleton width="100%" height={64} radius={theme.radius.md} />
        </SkeletonPulse>
      </Section>

      <Section>
        <SectionHeader title="Top models" />
        <SkeletonBars rows={3} accessibilityLabel={null} />
      </Section>
    </View>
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
function dailyMean(
  series: { mean: number; granularity: TimeRange['granularity']; windowTotal: number },
  range?: TimeRange
): number {
  if (range) {
    const elapsedDays = (range.end.getTime() - range.start.getTime()) / 86_400_000;
    if (elapsedDays > 0) return series.windowTotal / elapsedDays;
  }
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
const RANGE_SEGMENT_OPTIONS = RANGE_OPTIONS.map((option) => ({
  value: option.key,
  label: option.shortLabel,
}));
function plural(n: number, singular: string): string {
  return n === 1 ? `1 ${singular}` : `${formatInteger(n)} ${singular}s`;
}

/**
 * True while the server-named `Retry-After` wait on this error is still
 * running. Pull-to-refresh must honour it exactly as the ErrorState
 * "Try again" button does: re-firing inside the named window earns a fresh
 * 429 carrying a brand-new full deadline, so an eagerly pulled refresh
 * becomes an extendable lockout loop spending the rate limit the wait
 * exists to protect.
 */
function retryAfterWaiting(error: unknown): boolean {
  if (!error) return false;
  return retryAfterRemainingMs(toApiError(error)) > 0;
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
  const hydrated = useCredentialStore((s) => s.hydrated);
  const credentialError = useCredentialStore((s) => s.error);
  const keyLabel = useCredentialStore((s) => s.profile?.label ?? null);
  const verify = useCredentialStore((s) => s.verify);
  const verifying = useCredentialStore((s) => s.isRevalidating);
  const tier = useCredentialTier();
  const epoch = useCredentialEpoch();
  // Single-entry Connect, mirroring ManagementGate: the first press arms
  // the ref and further presses are dropped until this screen regains
  // focus (the user came back from /connect, so a press now is a fresh
  // intent). Without it a fast double-tap stacks two Connect screens
  // whose single `router.back()` on success would strand the duplicate.
  const isFocused = useIsFocused();
  const connectPushedRef = useRef(false);
  const connectWasFocusedRef = useRef(isFocused);
  useEffect(() => {
    if (isFocused && !connectWasFocusedRef.current) {
      connectPushedRef.current = false;
    }
    connectWasFocusedRef.current = isFocused;
  }, [isFocused]);
  const pushConnect = useCallback(() => {
    if (connectPushedRef.current) return;
    connectPushedRef.current = true;
    router.push('/connect');
  }, [router]);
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
    epoch: number;
    tier: string | null;
  } | null>(null);
  if (frozenOverview && (frozenOverview.epoch !== epoch || frozenOverview.tier !== tier)) {
    setFrozenOverview(null);
  }
  if (
    !overviewQuery.isPlaceholderData &&
    overviewQuery.data &&
    frozenOverview?.data !== overviewQuery.data &&
    (frozenOverview === null || frozenOverview.epoch === epoch)
  ) {
    setFrozenOverview({
      data: overviewQuery.data,
      timeRange: overviewQuery.timeRange,
      epoch,
      tier,
    });
  }
  // The frozen pair is also the retained window when a range switch (or a
  // bucket roll at UTC midnight, with no user action at all) *fails*:
  // placeholder data is only served while the new read is pending, so a
  // failed switch used to drop it and collapse the chart to an ErrorState
  // even though the previous window was on screen a moment earlier. A
  // same-window background failure keeps `data`, so it never reaches this
  // branch; an epoch/tier change discards the pair above, never rendering
  // one credential's window under another.
  const overviewFailedNoData = overviewQuery.data === undefined && overviewQuery.error !== null;
  const displayedFrozenOverview =
    frozenOverview &&
    frozenOverview.epoch === epoch &&
    frozenOverview.tier === tier &&
    connected &&
    (overviewQuery.isPlaceholderData || overviewFailedNoData)
      ? frozenOverview
      : null;
  const displayedOverviewData = displayedFrozenOverview?.data ?? overviewQuery.data;
  // `timeRange` below is the *displayed* window (the frozen pair's, while a
  // switch is in flight) and is what render labels read. Queries are still
  // issued for the *requested* window (`overviewQuery.timeRange`), so a
  // switch fetches the new period instead of re-asking for the frozen one.
  const requestedTimeRange = overviewQuery.timeRange;
  const timeRange = displayedFrozenOverview?.timeRange ?? requestedTimeRange;
  const previous = useMemo(() => previousPeriod(requestedTimeRange), [requestedTimeRange]);
  // Stagger the below-fold reads behind the hero read, exactly as Usage
  // staggers its breakdowns behind its series: on a cold start this screen
  // is focused (warm) at mount, and firing the previous-window deltas and
  // the Top-models ranking in the same tick as the hero chart/stats makes
  // below-fold POSTs compete with the first paint on a slow connection.
  // The latch flips when the hero read settles (success *or* error — a
  // failed chart must not strand the sections that render their own
  // states), with a bounded 3s fallback so a hung hero cannot hold them
  // forever. It is per credential episode (epoch + tier) and is *not*
  // reset by a range switch: placeholder data keeps serving meanwhile,
  // so the secondary reads keep fetching alongside the hero instead of
  // blanking mid-switch.
  const latchEpisode = `${epoch}:${tier ?? 'none'}`;
  const [secondaryReady, setSecondaryReady] = useState(false);
  const [latchEpisodeSeen, setLatchEpisodeSeen] = useState(latchEpisode);
  // Render-phase adjustment (the Usage latch / frozenOverview pattern): a
  // new episode re-arms the latch before the commit that would otherwise
  // enable the secondary reads on the new epoch's query keys.
  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setSecondaryReady(false);
  }
  const overviewSettledForLatch = overviewQuery.isSuccess || overviewQuery.isError;
  if (overviewSettledForLatch && !secondaryReady) setSecondaryReady(true);
  useEffect(() => {
    if (!analyticsEnabled || secondaryReady) return;
    const fallback = setTimeout(() => setSecondaryReady(true), 3_000);
    return () => clearTimeout(fallback);
  }, [analyticsEnabled, secondaryReady, latchEpisode]);
  const secondaryAnalyticsEnabled = analyticsEnabled && secondaryReady;
  const previousQuery = useAnalytics({
    tier,
    range,
    // An explicit window, not a filter: the comparison period is genuinely a
    // different window, and it has to be requested as one.
    timeRange: previous,
    metrics: [...OVERVIEW_STAT_METRICS],
    enabled: secondaryAnalyticsEnabled,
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
    enabled: secondaryAnalyticsEnabled,
  });
  // Hoisted once for the ranking's leading logos: one map build for the list
  // instead of one provider-icons subscription per row. Gated on the
  // capability as well as warmth: a regular key never renders Top models,
  // so fetching the provider list for it spends radio and JS for logos
  // that cannot appear. A capability flip enables the one-off fetch then.
  const providerIcons = useProviderIcons(warm && canAnalytics);

  const queryClient = useQueryClient();
  // Which external destination last failed to open (mirrors
  // ManagementGate): `openExternal` resolves `false` on every failure
  // shape, and a remedy row that silently does nothing is a dead end on
  // a primary recovery action. The destination string selects the Notice
  // rendered beside the row that was tapped.
  const [externalFailure, setExternalFailure] = useState<string | null>(null);

  // `openExternal` resolves `false` on every failure shape (no browser
  // handles the URL, a restricted work profile, a refused web popup).
  // A remedy row that discards that answer does literally nothing while
  // its hint promises a browser — so, mirroring ManagementGate, a failed
  // open raises a visible Notice naming the address to type instead.
  // These callbacks are hooks, so they live up here with the other hooks
  // — after the disconnected/checking early returns would flip the hook
  // count whenever a branch change crosses them.
  const openExternalDestination = useCallback(async (url: string, destination: string) => {
    const opened = await openExternal(url);
    setExternalFailure(opened ? null : destination);
  }, []);
  const openSetLimit = useCallback(() => {
    void openExternalDestination(KEYS_URL, 'openrouter.ai/settings/keys');
  }, [openExternalDestination]);
  const openCredits = useCallback(() => {
    void openExternalDestination(CREDITS_URL, 'openrouter.ai/settings/credits');
  }, [openExternalDestination]);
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
      // The server-named Retry-After wait gates every task here, exactly
      // as it gates the ErrorState button: re-firing a query inside its
      // named window earns a fresh 429 with a new full deadline. A gated
      // query is simply skipped — the manual latch still settles below,
      // so the spinner releases instead of wedging.
      const tasks: Promise<unknown>[] = [];
      if (!credentialError || retryAfterRemainingMs(credentialError) === 0) {
        tasks.push(verify());
      }
      if (connected && warm && canBalance && !retryAfterWaiting(creditsQuery.error)) {
        tasks.push(creditsQuery.refetch());
      }
      if (analyticsEnabled && !retryAfterWaiting(overviewQuery.error)) {
        tasks.push(overviewQuery.refetch());
      }
      // Observer refetch() bypasses `enabled`, so the secondary reads are
      // only pulled once their latch has enabled them (see above).
      if (secondaryAnalyticsEnabled) {
        if (!retryAfterWaiting(previousQuery.error)) tasks.push(previousQuery.refetch());
        if (!retryAfterWaiting(modelsQuery.error)) tasks.push(modelsQuery.refetch());
      }
      await settleOrPaused(queryClient, tasks);
      // Regular-key pull: verify() failure seeds nothing and keyQuery was
      // deliberately excluded. If the store still shows an error, refetch
      // /key through the normal path so failure surfaces — unless that
      // error carries a Retry-After wait still running (verify() is the
      // same `/key` probe, so refetching it inside the window is the
      // same extendable-lockout hole).
      const storeError = useCredentialStore.getState().error;
      if (storeError && retryAfterRemainingMs(storeError) === 0) {
        await settleOrPaused(queryClient, [keyQuery.refetch()]);
      }
    } finally {
      refreshInFlightRef.current = false;
      setManualRefreshing(false);
    }
  }, [
    queryClient,
    verify,
    credentialError,
    connected,
    warm,
    canBalance,
    analyticsEnabled,
    secondaryAnalyticsEnabled,
    creditsQuery,
    overviewQuery,
    previousQuery,
    modelsQuery,
    keyQuery,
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

  // Busy state for an explicit retry from the checking gate below. The
  // store's `isRevalidating` only covers a probe against an *already
  // connected* credential; a first check never sets it, so keying the retry
  // button off it alone left the button enabled with no progress while the
  // probe ran. The error is retained during the probe, so busy cannot ride
  // on error-clearing — it is this local latch (plus `verifying` /
  // `refreshBusy`) or nothing.
  const credentialRetryInFlightRef = useRef(false);
  const [credentialRetrying, setCredentialRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (credentialRetryInFlightRef.current) return;
    // The checking gate's pull-to-refresh lands here too, so the
    // Retry-After gate must live in the handler, not only in the
    // ErrorState button (which the pull bypasses entirely).
    if (credentialError && retryAfterRemainingMs(credentialError) > 0) return;
    credentialRetryInFlightRef.current = true;
    setCredentialRetrying(true);
    try {
      await verify();
    } finally {
      credentialRetryInFlightRef.current = false;
      setCredentialRetrying(false);
    }
  }, [verify, credentialError]);

  const series = displayedOverviewData?.series ?? null;

  const stats = useMemo(
    () => (displayedOverviewData ? summarizeRows(displayedOverviewData.adaptedRows) : null),
    [displayedOverviewData]
  );

  // The server omits a metric it has no data for, so rows can carry requests
  // and tokens with no spend column at all (`series.hasValue` false). That is
  // "not reported", never a measured $0: every spend-as-zero claim below —
  // the free-spend panel, the cost-per-request figure and its delta — is
  // gated on this, exactly as Usage gates on `metricUnavailable`.
  const spendUnavailable =
    series !== null && !series.hasValue && (displayedOverviewData?.adaptedRows.length ?? 0) > 0;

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
  // Additive spend is never null (an empty bucket is a true 0); `?? 0` keeps
  // the chart's `readonly number[]` contract now that `v` is `number | null`.
  const chartValues = useMemo(
    () => series?.points.map((point) => point.v ?? 0) ?? EMPTY_NUMBERS,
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

  // Settled previous pair, window- and epoch-tagged: deltas only when this
  // stored window exactly equals previousPeriod(displayed window) and it was
  // frozen under the current credential. Boolean placeholder equality is not
  // enough — on a rapid A->B->C switch both sides can be placeholder again
  // while holding B-current vs A-previous. A newly settled *empty* previous
  // window clears the pair rather than leaving a stale non-empty summary
  // eligible for the delta.
  const [settledPrevious, setSettledPrevious] = useState<{
    summary: ReturnType<typeof summarizeRows>;
    startMs: number;
    endMs: number;
    data: unknown;
    epoch: number;
  } | null>(null);
  if (
    !previousQuery.isPlaceholderData &&
    previousQuery.data &&
    settledPrevious?.data !== previousQuery.data
  ) {
    if (previousStats) {
      setSettledPrevious({
        summary: previousStats,
        startMs: previous.start.getTime(),
        endMs: previous.end.getTime(),
        data: previousQuery.data,
        epoch,
      });
    } else if (settledPrevious !== null) {
      // Newly settled data is a genuinely empty previous window: clear any
      // pair frozen from an earlier read. Guarded on non-null so a render
      // that already cleared it does not set state on every render.
      setSettledPrevious(null);
    }
  }
  const expectedPrevious = previousPeriod(timeRange);
  const previousCoherent =
    settledPrevious !== null &&
    settledPrevious.epoch === epoch &&
    settledPrevious.startMs === expectedPrevious.start.getTime() &&
    settledPrevious.endMs === expectedPrevious.end.getTime();
  const previousStatsForDelta = previousCoherent ? (settledPrevious?.summary ?? null) : null;
  // A half-reported token pair (prompt without completion, or the reverse)
  // folds to a partial sum, so the delta suppresses exactly as the Tokens
  // tile itself dashes when `hasTokens` is false.
  const previousTokensForDelta =
    previousStatsForDelta && previousStatsForDelta.hasTokens
      ? previousStatsForDelta.promptTokens + previousStatsForDelta.completionTokens
      : null;

  // Requests happened and every one was free: the honest zero-spend state.
  // The money figures demote and tokens take the chart's display slot.
  const spendFreeStats = stats?.spendFree ? stats : null;

  const modelsAdaptedRows = useMemo(
    () => (modelsQuery.data ? adaptRows(modelsQuery.data.rows) : []),
    [modelsQuery.data]
  );
  const topModelsRaw = useMemo(
    () =>
      buildRanked(modelsAdaptedRows, {
        dimension: MODEL_DIMENSION,
        valueColumn: COST_COLUMN,
        limit: MODEL_LIMIT,
        // At a zero grand total every cost ties, so the tie-break is what
        // decides the order: rank by tokens and say so, rather than by
        // insertion order while claiming to be ranked by spend.
        tieBreak: 'tokens',
      }),
    [modelsAdaptedRows]
  );

  /**
   * Whether the server reported spend at all for this ranking. `buildRanked`
   * folds an absent spend column to 0 (`readNumberOrZero`), which makes
   * "not reported" indistinguishable from a measured zero in the values
   * alone — so, like the chart's `series.hasValue` gate, reported-ness is
   * read from the source rows: some row carried the spend column.
   */
  const rankingSpendReported = modelsAdaptedRows.some(
    (row) => readNumber(row, COST_COLUMN) !== null
  );
  const allZeroSpendValues =
    topModelsRaw.length > 0 && topModelsRaw.every((item) => item.value === 0);
  /** True (reported) zero spend: every value is exactly 0. */
  const zeroSpendRanking = allZeroSpendValues && rankingSpendReported;
  /** Spend column absent entirely: the zeros are folds, not measurements. */
  const spendUnreportedRanking = allZeroSpendValues && !rankingSpendReported;

  /**
   * Zero/unreported spend has no share to show, so the bars re-value onto
   * the metric that actually ordered them. Gated on every value being 0,
   * not on `hasShare`: an all-negative (refund) ranking also has no share,
   * but its values are real money figures in a spend order, so re-valuing
   * them would misstate both the figures and the order. When tokens are
   * also unreported/all-zero the tokens tie-break fell through to request
   * count inside `buildRanked`, so the re-value falls through to requests
   * too (Usage's `revalueZeroSpend` parity) instead of printing `0 tok`
   * bars under a "ranked by tokens" caption.
   */
  const revaluedRanking = zeroSpendRanking || spendUnreportedRanking;
  const rankingRankedByTokens =
    revaluedRanking && topModelsRaw.reduce((sum, item) => sum + item.tokens, 0) > 0;
  /** Net-negative window: no positive spend, but negative values are real. */
  const negativeSpendRanking =
    !revaluedRanking &&
    topModelsRaw.length > 0 &&
    topModelsRaw.every((item) => item.value <= 0) &&
    topModelsRaw.some((item) => item.value < 0);
  const topModels = useMemo(
    () =>
      revaluedRanking
        ? topModelsRaw.map((item) => ({
            ...item,
            value: rankingRankedByTokens ? item.tokens : item.requestCount,
          }))
        : topModelsRaw,
    [topModelsRaw, revaluedRanking, rankingRankedByTokens]
  );

  const topFormatValue = useCallback(
    (value: number) => {
      if (!revaluedRanking) return formatMoney(value);
      return rankingRankedByTokens ? formatTokens(value) : formatInteger(value);
    },
    [revaluedRanking, rankingRankedByTokens]
  );
  const topFormatDetail = useCallback(
    (item: RankedItem) => {
      if (revaluedRanking) {
        return rankingRankedByTokens
          ? `${formatInteger(item.requestCount)} req`
          : item.tokens > 0
            ? `${formatTokens(item.tokens)} tok`
            : undefined;
      }
      if (item.key === '__other__') return `${formatTokens(item.tokens)} tok`;
      return item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined;
    },
    [revaluedRanking, rankingRankedByTokens]
  );

  const keyUsage = useMemo(
    () => summarizeKeyUsage(keyUsageInput(keyQuery.data ?? null)),
    [keyQuery.data]
  );
  const balance = useMemo(() => summarizeBalance(creditsQuery.data ?? null), [creditsQuery.data]);

  // Null when the token pair was not completely reported: the tile dashes
  // (`formatTokens(null)`) and the tokens delta suppresses via its
  // `totalTokens !== null` gate, instead of printing a half-reported sum.
  const totalTokens = stats && stats.hasTokens ? stats.promptTokens + stats.completionTokens : null;

  // A delta is only meaningful against the settled, window- and epoch-tagged
  // previous pair above (`previousCoherent`). Placeholder equality alone
  // breaks on a rapid double range switch (B-current vs A-previous both
  // serving placeholder), so it no longer gates anything.
  const deltaPairCoherent = previousCoherent;
  // Volume deltas are neutral facts (tone="neutral" at the Stat); semantic
  // colour is reserved for cost per request, the one delta with a worth.
  const requestsDelta = deltaForStat(
    deltaPairCoherent && stats && previousStatsForDelta
      ? boundedDelta(stats.requests, previousStatsForDelta.requests, { minBase: MIN_REQUESTS_BASE })
      : NO_DELTA,
    (previous) => plural(previous, 'request')
  );
  const tokensDelta = deltaForStat(
    deltaPairCoherent && stats && totalTokens !== null && previousTokensForDelta !== null
      ? boundedDelta(totalTokens, previousTokensForDelta, { minBase: MIN_TOKENS_BASE })
      : NO_DELTA,
    (previous) => `${formatTokens(previous)} tok`
  );
  const costPerRequestDelta = deltaForStat(
    deltaPairCoherent &&
      !spendUnavailable &&
      stats?.costPerRequest != null &&
      previousStatsForDelta?.costPerRequest != null
      ? boundedDelta(stats.costPerRequest, previousStatsForDelta.costPerRequest)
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

  // The empty-window remedy ("Show last 90 days") destroys itself when
  // pressed — the range change unmounts the focused button and screen-reader
  // focus falls to the top of the screen. Pending-focus flag: set by the
  // remedy, consumed once the 90d commit lands, moving focus to the chart
  // section (iOS `setAccessibilityFocus`; a no-op stub on Android) and
  // announcing the new state on every platform, per Sheet.tsx's split.
  const chartSectionRef = useRef<React.ElementRef<typeof Text>>(null);
  const remedyFocusPendingRef = useRef(false);
  // The remedy's own announce replaces the range-switch effect's generic
  // ones for this switch. A *separate* ref, set alongside the pending-focus
  // flag: the remedy effect is declared before the range-switch effect and
  // clears `remedyFocusPendingRef` as it runs, so checking that flag in the
  // range-switch effect would miss it (and clear it early). This one is
  // consumed-and-skipped by the range-switch effect before it announces.
  const suppressGenericAnnounceRef = useRef(false);
  useEffect(() => {
    if (!remedyFocusPendingRef.current || range !== '90d') return;
    remedyFocusPendingRef.current = false;
    const node = chartSectionRef.current ? findNodeHandle(chartSectionRef.current) : null;
    const target = node ?? chartSectionRef.current;
    if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    announce('Showing last 90 days');
  }, [range]);

  // Range switches keep the previous window on screen. A container `busy`
  // state is dropped by AT (Android maps only selected/disabled/checked; a
  // non-accessible iOS View surfaces nothing), so announce the transition
  // outright, once per flip (models-search pattern).
  const wasSwitchingRef = useRef(overviewQuery.isPlaceholderData);
  useEffect(() => {
    const wasSwitching = wasSwitchingRef.current;
    wasSwitchingRef.current = overviewQuery.isPlaceholderData;
    // The empty-window remedy already announced this switch (and moved
    // focus); a generic announce on top would say the same thing twice.
    // Consume the suppression before either announce below.
    if (suppressGenericAnnounceRef.current) {
      suppressGenericAnnounceRef.current = false;
      return;
    }
    if (!wasSwitching && overviewQuery.isPlaceholderData) {
      announce('Showing previous window while the new range loads');
    } else if (wasSwitching && !overviewQuery.isPlaceholderData) {
      // A failed switch settles back onto the retained frozen window: it
      // is still the previous window (its scope label says so), so
      // announcing "Now showing <new range>" would name a window that
      // never arrived.
      if (overviewQuery.error) return;
      // Name only the settled trend: Top models can still be serving the
      // previous window as placeholder data under its own scope swap, so
      // claiming the whole screen now shows the new range would be false
      // for that section (mirrors Usage).
      announce(`Now showing the ${timeRange.label} trend`);
    }
  }, [overviewQuery.isPlaceholderData, overviewQuery.error, timeRange.label]);

  const freshness = useMemo(() => {
    const stamps = [
      keyQuery.dataUpdatedAt,
      creditsQuery.dataUpdatedAt,
      overviewQuery.dataUpdatedAt,
      previousQuery.dataUpdatedAt,
      modelsQuery.dataUpdatedAt,
    ].filter((value): value is number => typeof value === 'number' && value > 0);
    return stamps.length > 0 ? Math.max(...stamps) : null;
  }, [
    keyQuery.dataUpdatedAt,
    creditsQuery.dataUpdatedAt,
    overviewQuery.dataUpdatedAt,
    previousQuery.dataUpdatedAt,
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
    const failed = [previousQuery, keyQuery, creditsQuery, overviewQuery, modelsQuery]
      .filter((query) => query.error !== null && query.data !== undefined)
      .sort((a, b) => (b.errorUpdatedAt ?? 0) - (a.errorUpdatedAt ?? 0))[0];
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

  const openModelLockRef = useRef(0);
  const openModel = useCallback(
    (item: RankedItem) => {
      // The collapsed remainder is not a model, and neither is a blank or
      // `unknown` model cell — routing to `/model/unknown` lands on a model
      // screen that 404s. A model id is always `author/slug`. Checked before
      // the latch so a non-pressable row never arms it against a real press.
      if (item.key === '__other__' || !item.key.includes('/')) return;
      // Double-tap guard: on a slow device the second tap lands before the
      // transition and would stack a duplicate detail screen. Repeats inside
      // 600ms are ignored.
      const now = Date.now();
      if (now - openModelLockRef.current < 600) return;
      openModelLockRef.current = now;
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
      if (item.key === '__other__' || !item.key.includes('/'))
        return <View style={{ width: 20, height: 20 }} />;
      const vendor = item.key.split('/')[0];
      // Same 20px spacer as the non-logo rows above: an empty vendor prefix
      // must not shift this label left of every other row's.
      return vendor ? (
        <VendorLogo
          vendor={vendor}
          size={20}
          icons={providerIcons}
          transitionMs={0}
          focused={isFocused ?? true}
          online={online}
        />
      ) : (
        <View style={{ width: 20, height: 20 }} />
      );
    },
    [providerIcons, isFocused, online]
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
            title={status === 'invalid' ? NO_KEY_HEADLINES.invalid : NO_KEY_HEADLINES.disconnected}
            body={
              status === 'invalid'
                ? 'OpenRouter did not accept the stored key, so there is nothing to report. Connect a different key to continue.'
                : 'OpenRouter has no way to tell this app who you are until it has a key. A Management key unlocks your balance, burn rate and top models; a regular key shows only its own spend and limits. You can browse the public model catalog without one.'
            }
          />
          {credentialError ? (
            <>
              <Text
                variant="caption"
                tone="tertiary"
                center
                style={{ paddingHorizontal: theme.spacing.huge }}
              >
                {credentialError.message}
              </Text>
              {credentialError.remedy ? (
                <Text
                  variant="caption"
                  tone="tertiary"
                  center
                  style={{ paddingHorizontal: theme.spacing.huge }}
                >
                  {credentialError.remedy}
                </Text>
              ) : null}
            </>
          ) : null}
          {/*
            `router.push`, not `<Link asChild>`.
          */}
          <Button
            label="Connect a key"
            block
            style={{ marginTop: theme.spacing.xl }}
            onPress={pushConnect}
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
      // Retry is the credential probe itself (`verify()`), not the whole
      // refresh batch. Busy rides the local retry latch plus `verifying` /
      // `refreshBusy`: the error is retained while the probe runs, so
      // error-clearing must not be what re-enters pending/skeleton.
      const credentialBusy = credentialRetrying || verifying || refreshBusy;
      return (
        <Screen
          testID="overview-checking"
          contentStyle={FILL}
          onRefresh={() => void retryCredential()}
          refreshing={credentialBusy}
          refreshTitle={undefined}
        >
          <ErrorState
            error={credentialError}
            onRetry={() => void retryCredential()}
            busy={credentialBusy}
          />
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
  // `spendUnavailable` is defined with the stats above, where the deltas
  // also read it.
  const seriesEmpty =
    series !== null &&
    !series.hasNonZero &&
    (series.hasValue || (displayedOverviewData?.adaptedRows.length ?? 0) === 0);
  const trimmedOnlyActive = series !== null && series.trimmedBucketValue !== 0;
  // Sign-aware trimmed wording: a partial period whose only activity is a
  // net refund/credit must not headline as "shows spend" over a negative
  // figure.
  const trimmedBucketIsCredit = series !== null && series.trimmedBucketValue < 0;
  const trimmedPeriodWord =
    series?.granularity === 'week' ? 'week' : series?.granularity === 'hour' ? 'hour' : 'period';

  // Chart+stats collapse on empty alone; models keeps its own pending/error
  // state below (#59). Top models section gates itself further down.
  const chartStatsEmpty =
    canAnalytics &&
    displayedOverviewData !== undefined &&
    seriesEmpty &&
    !trimmedOnlyActive &&
    stats?.isEmpty === true;
  const analyticsAllEmpty = chartStatsEmpty;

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
  const trend = series ? trendDirection(series) : 'flat';
  // How many buckets share the peak *as displayed* (sub-cent buckets that
  // both print as e.g. $10.00 tie). A tied peak must not be captioned
  // "peak … on <one date>" — singling out one tied bucket's day would name
  // a busiest day the displayed figures do not support.
  const peakTies = peak && series ? peakTieCount(series, formatMoney) : 0;
  const peakLabel = series
    ? series.granularity === 'hour'
      ? formatTimestamp(new Date(peak?.t ?? 0), { timeZoneName: true })
      : series.granularity === 'week'
        ? `week of ${formatBucketLabel(new Date(peak?.t ?? 0), 'day')}`
        : formatBucketLabel(new Date(peak?.t ?? 0), series.granularity)
    : '';
  const chartAccessibilityLabel =
    series && peak
      ? `Spend over time. ${formatMoney(series.windowTotal)} total${series.trimmedPartialBucket && series.trimmedBucketValue !== 0 ? ` including the current ${series.granularity === 'week' ? 'week' : series.granularity === 'hour' ? 'hour' : 'partial period'} to date` : ''}. Peak ${formatMoney(peak.v ?? series.peak)}${peakTies > 1 ? '' : ` on ${peakLabel}`}. ${describeShape(series)}. ${trendWord(trend)}.`
      : undefined;

  const externalFailureNotice = (destination: string) =>
    externalFailure === destination ? (
      <Notice
        tone="warning"
        title="Couldn't open your browser"
        body={`Go to ${destination} yourself.`}
        alert
      />
    ) : null;

  // The one-tap remedy for an empty window, offered where the empty panel is
  // — not at the Segmented the reader has already scrolled past.
  const showLast90DaysAction =
    range !== '90d' ? (
      <Button
        label="Show last 90 days"
        variant="secondary"
        size="sm"
        onPress={() => {
          remedyFocusPendingRef.current = true;
          suppressGenericAnnounceRef.current = true;
          handleRangeChange('90d');
        }}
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
          options={RANGE_SEGMENT_OPTIONS}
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
      <Screen
        onRefresh={onRefresh}
        refreshing={refreshBusy}
        refreshTitle={undefined}
        testID="overview-screen"
      >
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
            isOfflinePending(creditsQuery.isPending, creditsQuery.fetchStatus, online) ? (
              <ErrorState
                compact
                style={STATE}
                error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                onRetry={
                  creditsQuery.fetchStatus === 'paused'
                    ? undefined
                    : () => void creditsQuery.refetch()
                }
                paused={creditsQuery.fetchStatus === 'paused'}
                busy={creditsQuery.isFetching}
              />
            ) : creditsQuery.isPending || !creditsQuery.error ? (
              <SkeletonPulse accessibilityLabel="Loading balance">
                <Skeleton height={44} width="55%" />
              </SkeletonPulse>
            ) : (
              <ErrorState
                compact
                style={STATE}
                error={toApiError(creditsQuery.error)}
                onRetry={
                  creditsQuery.fetchStatus === 'paused'
                    ? undefined
                    : () => void creditsQuery.refetch()
                }
                paused={creditsQuery.fetchStatus === 'paused'}
                busy={creditsQuery.isFetching}
              />
            )
          ) : balance.isExhausted ? (
            <View style={{ gap: theme.spacing.sm }}>
              <MoneyDisplay
                amount={balance.remaining}
                caption={`${formatMoney(balance.used, { compact: false })} of ${formatMoney(balance.purchased, { compact: false })} used`}
              />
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
                value={balance.utilisationUnclamped ?? 1}
                tone={balance.isOver ? 'danger' : 'warning'}
                caption="Credits used"
              />
              <RemedyRow
                label="Add credits at openrouter.ai/settings/credits"
                hint="Opens openrouter.ai in your browser; this app has no purchase flow"
                onPress={openCredits}
              />
              {externalFailureNotice('openrouter.ai/settings/credits')}
            </View>
          ) : balance.purchased === 0 && balance.used === 0 ? (
            // Reported zeros (not nulls): nothing was ever purchased, so
            // "$0.00 of $0.00 used" over an empty meter would read as an
            // exhausted balance. Say the actual state instead, and point at
            // the free-model allowance in Key limits below.
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="title1" tone="primary">
                No credits purchased
              </Text>
              {keyUsage.freeModelLimit !== null ? (
                <Text variant="caption" tone="tertiary">
                  {`Free models draw on a daily allowance of ${plural(keyUsage.freeModelLimit, 'request')} — see Key limits below.`}
                </Text>
              ) : (
                <Text variant="caption" tone="tertiary">
                  No credits have been purchased yet.
                </Text>
              )}
              <RemedyRow
                label="Add credits at openrouter.ai/settings/credits"
                hint="Opens openrouter.ai in your browser; this app has no purchase flow"
                onPress={openCredits}
              />
              {externalFailureNotice('openrouter.ai/settings/credits')}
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
          isOfflinePending(keyQuery.isPending, keyQuery.fetchStatus, online) ? (
            <ErrorState
              compact
              style={STATE}
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={
                keyQuery.fetchStatus === 'paused' ? undefined : () => void keyQuery.refetch()
              }
              paused={keyQuery.fetchStatus === 'paused'}
              busy={keyQuery.isFetching}
            />
          ) : keyQuery.isPending || !keyQuery.error ? (
            <SkeletonPulse accessibilityLabel="Loading key spend">
              <Skeleton height={44} width="55%" />
            </SkeletonPulse>
          ) : (
            <ErrorState
              compact
              style={STATE}
              error={toApiError(keyQuery.error)}
              onRetry={
                keyQuery.fetchStatus === 'paused' ? undefined : () => void keyQuery.refetch()
              }
              paused={keyQuery.fetchStatus === 'paused'}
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
            <View>
              <SectionHeader
                title="Spend over time"
                scope={displayedFrozenOverview ? 'Previous window' : undefined}
                titleRef={chartSectionRef}
              />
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
            </View>
          </Section>
        ) : (
          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title="Spend over time"
                scope={displayedFrozenOverview ? 'Previous window' : undefined}
                titleRef={chartSectionRef}
              />
              {!overviewSettled ? (
                overviewQuery.isPending ? (
                  isOfflinePending(overviewQuery.isPending, overviewQuery.fetchStatus, online) ? (
                    <ErrorState
                      compact
                      style={STATE}
                      error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                      onRetry={
                        overviewQuery.fetchStatus === 'paused'
                          ? undefined
                          : () => void overviewQuery.refetch()
                      }
                      paused={overviewQuery.fetchStatus === 'paused'}
                      busy={overviewQuery.isFetching}
                    />
                  ) : (
                    <SkeletonPulse
                      accessibilityLabel="Loading spend over time"
                      style={{ gap: theme.spacing.md }}
                    >
                      <SkeletonChart height={190} />
                      <Skeleton width="70%" height={13} />
                    </SkeletonPulse>
                  )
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
                    onRetry={
                      overviewQuery.fetchStatus === 'paused'
                        ? undefined
                        : () => {
                            void overviewQuery.refetch();
                            void previousQuery.refetch();
                          }
                    }
                    paused={overviewQuery.fetchStatus === 'paused'}
                    busy={overviewQuery.isFetching || previousQuery.isFetching}
                  />
                ) : null
              ) : series === null ? null : spendUnavailable ? (
                <Surface level="base" padding={theme.spacing.lg}>
                  <EmptyState
                    compact
                    icon="usage"
                    style={STATE}
                    title="Spend was not reported for this window"
                    body="OpenRouter returned activity without a spend figure, so no spend total can be shown."
                  />
                </Surface>
              ) : seriesEmpty && trimmedOnlyActive && series ? (
                <Surface level="base" padding={theme.spacing.lg}>
                  <EmptyState
                    compact
                    icon="usage"
                    style={STATE}
                    title={`Current ${trimmedPeriodWord} to date shows ${trimmedBucketIsCredit ? 'a credit' : 'spend'}`}
                    body={`${formatMoney(series.trimmedBucketValue)} in the current partial ${trimmedPeriodWord} — completed periods show no spend in this window.`}
                  />
                </Surface>
              ) : seriesEmpty ? (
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
                      accessibilityLabel={plural(
                        spendFreeStats.promptTokens + spendFreeStats.completionTokens,
                        'token'
                      )}
                    >
                      {formatTokens(spendFreeStats.promptTokens + spendFreeStats.completionTokens)}
                    </Text>
                    <Text variant="captionStrong" tone="secondary">
                      All requests free in this window
                    </Text>
                    <Text variant="caption" tone="tertiary">
                      {`${plural(spendFreeStats.requests, 'request')} · ${formatMoney(spendFreeStats.totalCost)} spend`}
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
                    accessibilityLabel={chartAccessibilityLabel}
                    color={overviewSwitching ? theme.colors.textTertiary : undefined}
                  />
                  <Text variant="caption" tone="tertiary">
                    {[
                      `${formatMoney(series.windowTotal)} total`,
                      describeShape(series),
                      `~${formatMoney(dailyMean(series, timeRange))}/day`,
                      // The a11y label already announced the peak day and
                      // the trend; sighted readers get the same salient
                      // facts here (Usage's caption grammar), instead of
                      // only discovering the spike by scrubbing to a
                      // handle parked on it.
                      peak
                        ? `peak ${formatMoney(peak.v ?? series.peak)}${peakTies > 1 ? '' : ` on ${peakLabel}`}`
                        : null,
                      trendWord(trend),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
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
            <SectionHeader
              title="This period"
              scope={displayedFrozenOverview ? 'Previous window' : undefined}
            />
            {!overviewSettled ? (
              // Pending: skeleton. Failed with nothing cached: the chart
              // section above owns the one ErrorState for this shared read, so
              // this section stays quiet instead of shouting the same sentence.
              // Offline-pending is the same ownership: quiet (`null`), never
              // a skeleton pulsing indefinitely for a paused read.
              overviewQuery.isPending ? (
                isOfflinePending(
                  overviewQuery.isPending,
                  overviewQuery.fetchStatus,
                  online
                ) ? null : (
                  <SkeletonStats count={4} wrap accessibilityLabel="Loading this period" />
                )
              ) : null
            ) : stats === null ? null : (
              <Surface level="base" padding={theme.spacing.lg}>
                <View style={[styles.grid, { gap: theme.spacing.lg }]}>
                  <Stat
                    label="Requests"
                    reserveDeltaSlot
                    reserveLabelLines
                    reserveDetailSlot
                    value={stats.requestsReported ? formatInteger(stats.requests) : '—'}
                    delta={requestsDelta.delta}
                    deltaTone="neutral"
                    detail={requestsDelta.detail}
                    style={styles.cell}
                  />
                  <Stat
                    label="Tokens"
                    reserveDeltaSlot
                    reserveLabelLines
                    reserveDetailSlot
                    value={formatTokens(totalTokens)}
                    delta={tokensDelta.delta}
                    deltaTone="neutral"
                    detail={tokensDelta.detail}
                    style={styles.cell}
                  />
                  <Stat
                    label="Cost per request"
                    reserveDeltaSlot
                    reserveLabelLines
                    reserveDetailSlot
                    value={spendUnavailable ? formatMoney(null) : formatMoney(stats.costPerRequest)}
                    delta={costPerRequestDelta.delta}
                    deltaTone="semantic"
                    higherIsBetter={false}
                    detail={
                      spendUnavailable
                        ? 'Spend not reported'
                        : (costPerRequestDelta.detail ??
                          (stats.spendFree ? 'All requests free' : undefined))
                    }
                    style={styles.cell}
                  />
                  {stats.reasoningShare !== null ? (
                    <Stat
                      label="Reasoning share"
                      reserveDeltaSlot
                      reserveLabelLines
                      reserveDetailSlot
                      value={formatPercent(stats.reasoningShare, { decimals: 0 })}
                      detail={`of ${formatTokens(stats.completionTokens)} output`}
                      style={styles.cell}
                    />
                  ) : (
                    <Stat
                      label="Reasoning share"
                      reserveDeltaSlot
                      reserveLabelLines
                      reserveDetailSlot
                      value="—"
                      // `reasoningShare` is null for two different causes
                      // (mirrors Usage's InsightCard): no completion
                      // tokens at all, or a window whose rows carried
                      // completion tokens but no reported reasoning
                      // column. Only the first may claim there were no
                      // output tokens.
                      detail={
                        stats.completionTokens > 0 ? 'Reasoning not reported' : 'No output tokens'
                      }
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
          isOfflinePending(keyQuery.isPending, keyQuery.fetchStatus, online) ? (
            <ErrorState
              compact
              style={STATE}
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={
                keyQuery.fetchStatus === 'paused' ? undefined : () => void keyQuery.refetch()
              }
              paused={keyQuery.fetchStatus === 'paused'}
              busy={keyQuery.isFetching}
            />
          ) : keyQuery.isPending || !keyQuery.error ? (
            <SkeletonPulse
              accessibilityLabel="Loading key limits"
              style={{ gap: theme.spacing.md }}
            >
              <Skeleton width="55%" height={18} />
              <Skeleton width="100%" height={8} radius={theme.radius.md} />
              <Skeleton width="70%" height={13} />
              <Skeleton width="100%" height={8} radius={theme.radius.md} />
              <Skeleton width="60%" height={13} />
              <Skeleton width="100%" height={64} radius={theme.radius.md} />
            </SkeletonPulse>
          ) : (
            <ErrorState
              compact
              style={STATE}
              error={toApiError(keyQuery.error)}
              onRetry={
                keyQuery.fetchStatus === 'paused' ? undefined : () => void keyQuery.refetch()
              }
              paused={keyQuery.fetchStatus === 'paused'}
              busy={keyQuery.isFetching}
            />
          )
        ) : (
          <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
            <View style={styles.spread}>
              <Text variant="bodyStrong" numberOfLines={1} style={styles.spreadText}>
                {keyLabel ?? 'Connected key'}
              </Text>
              {showKeyUsageFigure && keyUsage.usage !== null ? (
                <Text variant="callout" tone="secondary" tabular>
                  {formatMoney(keyUsage.usage)}
                </Text>
              ) : null}
            </View>

            {keyUsage.isUncapped ? (
              <>
                {/* The meter below carries the "no spend cap" statement on
                    its own; a warning chip repeating it (plus an icon line)
                    stated the same fact three times. The sentence here is
                    the consequence, not a second statement of the cap. */}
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
                {externalFailureNotice('openrouter.ai/settings/keys')}
              </>
            ) : (
              <>
                <View style={{ gap: theme.spacing.xs }}>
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
                  <ResetCountdown
                    reset={keyQuery.data?.limit_reset ?? null}
                    fallback="Does not reset automatically"
                  />
                </View>
              </>
            )}

            {/* §7.2's free-model counter. It comes from `/key`, which both
                tiers can read, and it is reported as a daily allowance — a
                different quantity from the spend cap above, so it gets the
                same mini-meter treatment rather than a second visual
                language for the same kind of quantity. */}
            {keyUsage.freeModelLimit !== null ? (
              <View style={{ gap: theme.spacing.xs }}>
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
                {freeModelUsedFraction !== null ? (
                  // No visible caption: the spread row above already carries
                  // the label, and a meter caption would print it twice. The
                  // accessibility label still names the meter.
                  <ProgressMeter
                    value={freeModelUsedFraction}
                    tone={consumptionTone(freeModelUsedFraction)}
                    accessibilityLabel="Free-model requests today"
                  />
                ) : null}
                <Text variant="micro" tone="tertiary">
                  {keyUsage.isFreeTier
                    ? 'Free models draw on this daily allowance instead of your credits.'
                    : keyUsage.isUncapped
                      ? 'Free models draw on a separate daily allowance.'
                      : 'Free models draw on a separate daily allowance, not on the spend cap above.'}
                </Text>
              </View>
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
                  reserveLabelLines
                  reserveDetailSlot
                  style={styles.keyStat}
                />
                <Stat
                  label="This week"
                  detail="UTC week"
                  value={formatMoney(keyUsage.weekly)}
                  align="left"
                  reserveLabelLines
                  reserveDetailSlot
                  style={styles.keyStat}
                />
                <Stat
                  label="This month"
                  detail="UTC month"
                  value={formatMoney(keyUsage.monthly)}
                  align="left"
                  reserveLabelLines
                  reserveDetailSlot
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
      {canAnalytics &&
      !(chartStatsEmpty && modelsSettled && topModelsRaw.length === 0 && !modelsQuery.error) ? (
        <Section>
          <View style={{ gap: theme.spacing.md }}>
            <SectionHeader
              title="Top models"
              scope={modelsQuery.isPlaceholderData ? 'Previous window' : undefined}
            />
            {!modelsSettled ? (
              modelsQuery.isPending ? (
                isOfflinePending(modelsQuery.isPending, modelsQuery.fetchStatus, online) ? (
                  <ErrorState
                    compact
                    style={STATE}
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    onRetry={
                      modelsQuery.fetchStatus === 'paused'
                        ? undefined
                        : () => void modelsQuery.refetch()
                    }
                    paused={modelsQuery.fetchStatus === 'paused'}
                    busy={modelsQuery.isFetching}
                  />
                ) : (
                  <SkeletonBars rows={3} accessibilityLabel="Loading top models" />
                )
              ) : modelsQuery.error ? (
                <ErrorState
                  compact
                  style={STATE}
                  error={toApiError(modelsQuery.error)}
                  onRetry={
                    modelsQuery.fetchStatus === 'paused'
                      ? undefined
                      : () => void modelsQuery.refetch()
                  }
                  paused={modelsQuery.fetchStatus === 'paused'}
                  busy={modelsQuery.isFetching}
                />
              ) : null
            ) : topModelsRaw.length === 0 ? (
              <Text variant="caption" tone="secondary">
                No models recorded in this window.
              </Text>
            ) : (
              <View style={{ gap: theme.spacing.md }}>
                {spendUnreportedRanking ? (
                  <Text variant="caption" tone="tertiary">
                    {rankingRankedByTokens
                      ? 'Spend not reported — ranked by tokens'
                      : 'Spend not reported — ranked by requests'}
                  </Text>
                ) : zeroSpendRanking ? (
                  <Text variant="caption" tone="tertiary">
                    {rankingRankedByTokens
                      ? 'Ranked by tokens — no spend in this window'
                      : 'Ranked by requests — no spend in this window'}
                  </Text>
                ) : negativeSpendRanking ? (
                  <Text variant="caption" tone="tertiary">
                    Ranked by spend — no positive spend in this window
                  </Text>
                ) : null}
                <RankedBars
                  items={topModels}
                  formatValue={topFormatValue}
                  formatDetail={topFormatDetail}
                  onPressItem={openModel}
                  isItemPressable={isModelPressable}
                  leading={renderModelLeading}
                  maxRows={MODEL_LIMIT + 1}
                  accessibilityLabel="Top models"
                  accessibilityHint="Opens the model detail page"
                />
                {modelsQuery.data?.truncated ? <TruncationNote /> : null}
              </View>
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
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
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
      <RowChevron size={16} tone="tertiary" />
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
