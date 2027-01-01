/**
 * Overview — the home tab: how much is left, how fast it is going, and
 * whether anything is wrong.
 *
 * The hero changes meaning with the credential: a management key shows the
 * account balance ("Left"); a regular key has no balance endpoint, so the
 * hero shows that key's own spend from `GET /key`, captioned as key-scoped.
 * Analytics sections require `useCan('analytics.query')` and come from one
 * current-window read plus a previous-window read for deltas.
 *
 * Error branches are gated on `data === undefined`: a failed background
 * refetch keeps retained figures under the stale FreshnessNote; only a
 * total first-load failure replaces the screen with one ErrorState.
 */

import { useIsFocused, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { RankedBars, TimeSeriesChart } from '../../components/charts';
import { isPressableModelItem } from '../../components/charts/DonutChart';
import { FreshnessNote } from '../../components/FreshnessNote';
import { KeysToWatch } from '../../components/keys/KeysToWatch';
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
  NoKeyState,
  Notice,
  PartialNotice,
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
  REFETCH_INTERVALS,
  settleOrPaused,
  useAnalytics,
  useApiKeys,
  useCredits,
  useKeyInfo,
  useOverviewAnalytics,
  nowBucketStart,
  useProviderIconsWithMeta,
  type OverviewAnalyticsData,
} from '../../hooks/queries';
import { useIsAppActive, useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import {
  adaptRows,
  DIMENSIONS,
  METRICS,
  readNumber,
  type AnalyticsRow,
} from '../../lib/analytics/rows';
import {
  boundedDelta,
  buildRanked,
  describeShape,
  peakInfo,
  trendDirection,
  trendWord,
  type BoundedDelta,
  type RankedItem,
} from '../../lib/analytics/series';
import { summarizeBalance, summarizeKeyUsage, summarizeRows } from '../../lib/analytics/summary';
import { CREDITS_URL, KEYS_URL } from '../../lib/api/capabilities';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import type { KeyInfo } from '../../lib/api/schemas';
import { useSingleFlightExternalOpen } from '../../lib/external';
import {
  RANGE_OPTIONS,
  buildTimeRange,
  formatBucketReadout,
  formatLastUpdated,
  formatPointRangeLabel,
  type RangeKey,
  type TimeRange,
} from '../../lib/format/dates';
import { formatInteger, formatMoney, formatPercent, formatTokens } from '../../lib/format/numbers';
import {
  CLIPBOARD_CLEARED_MESSAGE,
  CLIPBOARD_CLEAR_ERROR_MESSAGE,
  useCan,
  useCredentialEpoch,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../../state/credential';
import { useAnalyticsRangeStore } from '../../state/analyticsRange';
import { haptics, useTheme } from '../../theme/ThemeProvider';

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
  // Server-reported total, matching `OVERVIEW_STAT_METRICS`.
  METRICS.tokensTotal,
];
/** Bars shown before buildRanked collapses the remainder into an "N more" row. */
const MODEL_LIMIT = 6;

/**
 * Volume-delta floors: below these previous-period bases a percent is a
 * meaningless headline, so `boundedDelta` renders the absolute previous
 * figure instead.
 */
const MIN_REQUESTS_BASE = 1_000;
const MIN_TOKENS_BASE = 1_000_000;

/**
 * First paint, while the stored key is being verified: a skeleton shaped
 * like the real content at the real heights, never a centred spinner.
 */
function OverviewSkeleton() {
  const theme = useTheme();
  // SectionHeaders stay outside every pulse so heading navigation can reach them.
  return (
    <View style={{ gap: theme.spacing.xl }}>
      <SkeletonPulse accessibilityLabel="Loading overview" style={{ gap: theme.spacing.md }}>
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
 * The window immediately before the selected one, same width, for
 * period-over-period deltas. Requested as an explicit window: filtering
 * the current window could only intersect it to empty.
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
 * The 90D range's label, sentence-cased, derived from the bucketed start
 * (never the wall clock or the possibly-frozen displayed label) so every
 * mention of the span agrees with the window actually opened.
 */
function ninetyDaySentenceLabel(): string {
  const label = buildTimeRange('90d', nowBucketStart('90d')).label;
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/** Mean spend per calendar day, for the "how fast am I burning it" caption. */
function dailyMean(series: { windowTotal: number }, range: TimeRange): number {
  const elapsedDays = (range.end.getTime() - range.start.getTime()) / 86_400_000;
  return series.windowTotal / elapsedDays;
}

interface StatDeltaView {
  delta: number | null;
  detail?: string;
}

/**
 * Turns a `boundedDelta` verdict into `Stat` props: a percent renders as
 * the delta; a small-base verdict renders the absolute previous figure.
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
  spokenLabel: `${option.shortLabel} — ${option.label}`,
}));
function plural(n: number, singular: string): string {
  return n === 1 ? `1 ${singular}` : `${formatInteger(n)} ${singular}s`;
}

/**
 * True while the server-named `Retry-After` wait on this error is running.
 * Refresh paths must honour it: refiring inside the window earns a fresh
 * 429 with a new full deadline.
 */
function retryAfterWaiting(error: unknown): boolean {
  if (!error) return false;
  return retryAfterRemainingMs(toApiError(error)) > 0;
}

/**
 * Normalises `is_free_tier` (nullable in the schema) to the summary's
 * optional boolean at the call site.
 */
function keyUsageInput(info: KeyInfo | null) {
  if (!info) return null;
  return { ...info, is_free_tier: info.is_free_tier ?? undefined };
}

/**
 * The last settled `{rows, window}` pair for the Top-models ranking, so a
 * failed switch keeps rendering the retained window under "Previous
 * window" instead of an ErrorState. Freezing is gated by the caller while
 * the hero is on the previous window; an epoch/tier change discards it.
 */
interface FrozenRowsPair {
  rows: AnalyticsRow[];
  timeRange: TimeRange;
  epoch: number;
  tier: string | null;
  truncated: boolean;
  updatedAt: number;
}

function useFrozenRowsPair(args: {
  rows: AnalyticsRow[];
  canFreeze: boolean;
  timeRange: TimeRange;
  epoch: number;
  tier: string | null;
  truncated: boolean;
  updatedAt: number;
}): FrozenRowsPair | null {
  const [pair, setPair] = useState<FrozenRowsPair | null>(null);
  if (pair && (pair.epoch !== args.epoch || pair.tier !== args.tier)) {
    setPair(null);
  }
  if (args.canFreeze && pair?.rows !== args.rows && (pair === null || pair.epoch === args.epoch)) {
    setPair({
      rows: args.rows,
      timeRange: args.timeRange,
      epoch: args.epoch,
      tier: args.tier,
      truncated: args.truncated,
      updatedAt: args.updatedAt,
    });
  }
  return pair && pair.epoch === args.epoch && pair.tier === args.tier ? pair : null;
}

/**
 * The checking gate's error branch, as a leaf subscribing to
 * `isRevalidating` alone, so foreground probes do not re-render the whole
 * screen body.
 */
function CredentialCheckingGate({
  error,
  retrying,
  refreshBusy,
  onRetry,
}: {
  error: ApiError;
  retrying: boolean;
  refreshBusy: boolean;
  onRetry: () => void;
}) {
  const verifying = useCredentialStore((s) => s.isRevalidating);
  const busy = retrying || verifying || refreshBusy;
  return (
    <Screen
      testID="overview-checking"
      contentStyle={FILL}
      onRefresh={onRetry}
      refreshing={busy}
      refreshDisabledUntil={error.retryAfterUntil}
      refreshTitle={undefined}
    >
      <ScreenTitle title="Overview" />
      <ErrorState error={error} onRetry={onRetry} busy={busy} />
    </Screen>
  );
}

type QueryLike = {
  error: unknown;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  isFetching: boolean;
  refetch: () => Promise<unknown>;
};

/** Compact first-load error for a section read: offline (paused) or the read's own error. */
function CompactQueryError({
  query,
  offline = false,
  onRetry,
  busy,
}: {
  query: QueryLike;
  offline?: boolean;
  onRetry?: () => void;
  busy?: boolean;
}) {
  return (
    <ErrorState
      compact
      announceOnMount
      style={STATE}
      error={
        offline
          ? new ApiError({ kind: 'offline', message: 'You are offline.' })
          : toApiError(query.error)
      }
      onRetry={
        query.fetchStatus === 'paused' ? undefined : (onRetry ?? (() => void query.refetch()))
      }
      paused={query.fetchStatus === 'paused'}
      busy={busy ?? query.isFetching}
    />
  );
}

/** The chart/ranking empty state: a base Surface around one compact EmptyState. */
function EmptyPanel({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <EmptyState compact icon="usage" style={STATE} title={title} body={body} action={action} />
    </Surface>
  );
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
  const epoch = useCredentialEpoch();
  // Single-entry Connect: first press arms the ref until regained focus,
  // so a double-tap cannot stack two Connect screens.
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
  const canManageKeys = useCan('keys.manage');

  // The per-tab range store: Overview's scope only. `setRange('overview', …)`
  // leaves Usage's 30D default untouched.
  const range = useAnalyticsRangeStore((s) => s.overviewRange);
  const setRange = useAnalyticsRangeStore((s) => s.setRange);
  const handleRangeChange = useCallback((next: RangeKey) => setRange('overview', next), [setRange]);

  const warm = useTabWarm();
  const online = useIsOnline();
  // The secondary latch below re-arms on the full focused && active edge,
  // not nav focus alone: foregrounding on this tab refires the hero too.
  const appActive = useIsAppActive();
  const analyticsEnabled = connected && canAnalytics && warm;

  const keyQuery = useKeyInfo(tier, connected && warm);
  const creditsQuery = useCredits(tier, connected && warm);
  // ONE current-window analytics read: chart series and stat totals are both
  // derived from it (the series is the `total_usage` column of the same
  // response), instead of two overlapping polls per tick.
  const overviewQuery = useOverviewAnalytics(tier, range, analyticsEnabled);
  // Freeze the last settled {data, timeRange} pair: while placeholder data
  // (the previous window) is served, render that pair on its own axis so
  // no figure describes the wrong window.
  // Render-phase adjustment (the `useNowBucket` pattern): a settled payload
  // re-freezes the pair before the commit that renders it, so a later
  // placeholder render already holds the previous window.
  const [frozenOverview, setFrozenOverview] = useState<{
    data: OverviewAnalyticsData;
    timeRange: TimeRange;
    /** When this payload was actually read — the freshness stamp of the
     * retained window, so a sibling query succeeding on the new window (or
     * still polling) cannot stamp the old window "just now". */
    dataUpdatedAt: number;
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
      dataUpdatedAt: overviewQuery.dataUpdatedAt,
      epoch,
      tier,
    });
  }
  // A failed switch also keeps the frozen pair (placeholder data ends on
  // failure); an epoch/tier change discards it above.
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
  // Stagger below-fold reads behind the hero read (3s fallback, per
  // credential episode, not reset by range switches) so cold-start POSTs
  // do not compete with first paint.
  const latchEpisode = `${epoch}:${tier ?? 'none'}`;
  const [secondaryReady, setSecondaryReady] = useState(false);
  const [latchEpisodeSeen, setLatchEpisodeSeen] = useState(latchEpisode);
  // The latch releases when the hero settles past this stamp (dataUpdatedAt
  // or errorUpdatedAt); a boolean cannot re-arm, since the old success
  // stays `isSuccess` forever.
  const [latchHeroStamp, setLatchHeroStamp] = useState(0);
  const heroLatchStamp = Math.max(
    overviewQuery.dataUpdatedAt || 0,
    overviewQuery.errorUpdatedAt || 0
  );
  // Render-phase: a new episode, or a foreground return with stale hero
  // data, re-arms the latch in the return commit itself.
  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setSecondaryReady(false);
    setLatchHeroStamp(0);
  }
  if (!secondaryReady && heroLatchStamp > latchHeroStamp) setSecondaryReady(true);
  const latchForeground = isFocused && appActive;
  const [latchWasForeground, setLatchWasForeground] = useState(latchForeground);
  if (latchForeground !== latchWasForeground) {
    const returning = latchForeground && !latchWasForeground;
    setLatchWasForeground(latchForeground);
    if (returning && secondaryReady) {
      const heroUpdatedAt = overviewQuery.dataUpdatedAt;
      // eslint-disable-next-line react-hooks/purity -- a focus edge is an external event; the read is stable for the frame it adjusts (the FreshnessNote precedent)
      const heroStale = heroUpdatedAt === 0 || Date.now() - heroUpdatedAt > REFETCH_INTERVALS.live;
      if (heroStale) {
        setSecondaryReady(false);
        setLatchHeroStamp(heroLatchStamp);
      }
    }
  }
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
    // A ranking, not a series: no granularity, or the limit would cut
    // inside every day instead of once across the window.
    granular: false,
    limit: MODEL_LIMIT + 1,
    enabled: secondaryAnalyticsEnabled,
  });
  // One `useProviderIconsWithMeta` observer for the provider-icons map and
  // its stamp, gated on the latch: a regular key never renders logos, and
  // the list must not join the cold-start hero burst.
  const { icons: providerIcons, dataUpdatedAt: providerIconsUpdatedAt } =
    useProviderIconsWithMeta(secondaryAnalyticsEnabled);
  // Shares its cache entry with the Keys tab.
  const keyListQuery = useApiKeys(tier, secondaryAnalyticsEnabled && canManageKeys);

  const queryClient = useQueryClient();
  // A failed external open raises a Notice (and a native announcement)
  // naming the address to type: a remedy row that silently does nothing
  // is a dead end. The single-flight hook owns the settle token.
  const announceExternalFailure = useCallback((destination: string) => {
    if (Platform.OS !== 'web') {
      announce(`Couldn't open that page. Go to ${destination} yourself.`);
    }
  }, []);
  const { open: openExternalDestination, failedDest: externalFailure } =
    useSingleFlightExternalOpen({ onFailure: announceExternalFailure });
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
      // `verify()` writes under `keyQuery`'s cache entry, so /key is not
      // refetched here. Each refetch is gated like its query's `enabled`,
      // and on that read's Retry-After wait.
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
      // Secondary reads only once their latch has enabled them.
      if (secondaryAnalyticsEnabled) {
        if (!retryAfterWaiting(previousQuery.error)) tasks.push(previousQuery.refetch());
        if (!retryAfterWaiting(modelsQuery.error)) tasks.push(modelsQuery.refetch());
        if (canManageKeys && !retryAfterWaiting(keyListQuery.error)) {
          tasks.push(keyListQuery.refetch());
        }
      }
      await settleOrPaused(queryClient, tasks);
      // If verify() left a store error (regular-key pull), refetch /key
      // through the normal path — unless its Retry-After wait still runs.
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
    canManageKeys,
    keyListQuery,
  ]);

  // A *re*-read only: skeletons have nothing to re-read, so the spinner
  // waits until some query holds data.
  const refreshing = [
    keyQuery,
    creditsQuery,
    overviewQuery,
    previousQuery,
    modelsQuery,
    keyListQuery,
  ].some((query) => query.isFetching && query.data !== undefined && !query.isPlaceholderData);
  // Manual pulls (and the credential probe they await) stay visible even
  // when no enabled query has data yet — notably the regular-key tier.
  const refreshBusy = manualRefreshing || refreshing;

  // No screen-wide pull deadline here: `onRefresh` already gates per
  // query, so a max-across-reads deadline would disable the whole pull
  // for one read's Retry-After window. The checking branch keeps its own.

  /** Refetch one read unless its own Retry-After wait is still running. */
  const refetchUnlessWaiting = useCallback(
    (query: { error: unknown; refetch: () => Promise<unknown> }) => {
      if (!retryAfterWaiting(query.error)) void query.refetch();
    },
    []
  );

  // Busy state for the checking-gate retry: `isRevalidating` alone never
  // covers a first check, so the button needs this local latch.
  const credentialRetryInFlightRef = useRef(false);
  const [credentialRetrying, setCredentialRetrying] = useState(false);
  // Disconnected clipboard-clear retry (Usage/Settings parity): local
  // latch for the button's loading state while the store re-clears.
  const retryClipboardClear = useCredentialStore((s) => s.retryClipboardClear);
  const [clipboardRetrying, setClipboardRetrying] = useState(false);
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

  // Absent spend column is "not reported", never a measured $0: every
  // spend-as-zero claim below is gated on this.
  const spendUnavailable =
    series !== null && !series.hasValue && (displayedOverviewData?.adaptedRows.length ?? 0) > 0;

  const displayedAdaptedRows = displayedOverviewData?.adaptedRows ?? [];
  /** Any row reported a completion-token column (a measured 0 counts). */
  const completionReportedOnScreen = displayedAdaptedRows.some(
    (row) => (readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens')) !== null
  );

  // Keyed on `series` so the chart's memos stay stable across renders.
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

  // Caption facts computed once per series; consumers suppress the peak
  // date whenever `tieCount > 1` (a tied peak has no single busiest day).
  const chartCaption = useMemo(() => {
    // One `peakInfo` pass for the peak and its displayed-tie count.
    const info = series ? peakInfo(series, formatMoney) : null;
    const peak = info?.point ?? null;
    const peakLabel =
      series && peak ? formatBucketReadout(new Date(peak.t), series.granularity) : '';
    return {
      shape: series ? describeShape(series) : '',
      trend: series ? trendDirection(series) : 'flat',
      peak,
      tieCount: info?.tieCount ?? 0,
      peakLabel,
    };
  }, [series, formatMoney]); // eslint-disable-line react-hooks/exhaustive-deps -- formatMoney is module-scope stable; listed because the displayed-tie count is defined in terms of it

  /**
   * Deltas exist only when the comparison window genuinely produced
   * numbers; a genuinely empty previous window has no ratio to report.
   */
  const previousStats = useMemo(() => {
    if (!previousQuery.data) return null;
    const summary = summarizeRows(adaptRows(previousQuery.data.rows));
    return summary.isEmpty ? null : summary;
  }, [previousQuery.data]);

  // Settled previous pair, window- and epoch-tagged: deltas only when
  // this window exactly equals previousPeriod(displayed). A newly settled
  // empty window clears the pair.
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
      // Newly settled empty window: clear any frozen pair.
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
  // No reportable token total (incomplete halves and no server-reported
  // total) folds to a partial sum, so the delta suppresses exactly as the
  // Tokens tile itself dashes when `totalTokens` is null.
  const previousTokensForDelta = previousStatsForDelta?.totalTokens ?? null;

  // Requests happened and every one was free (per-row `spendFree`,
  // including the BYOK limb): money demotes, tokens take the chart slot.
  const spendFreeStats = stats?.spendFree ? stats : null;

  // The previous-period read failed with nothing cached: its notice
  // carries `announceOnMount` so the failure is spoken on native.
  const previousReadFailedNoData =
    canAnalytics &&
    displayedOverviewData !== undefined &&
    !overviewQuery.isPlaceholderData &&
    previousQuery.data === undefined &&
    previousQuery.error !== null &&
    !previousStatsForDelta;

  const modelsAdaptedRows = useMemo(
    () => (modelsQuery.data ? adaptRows(modelsQuery.data.rows) : []),
    [modelsQuery.data]
  );
  // Top models freeze with the hero: while the hero shows the previous
  // window, the ranking keeps rendering its frozen pair.
  const modelsFailedNoData = modelsQuery.data === undefined && modelsQuery.error !== null;
  const showingFrozenAfterFailure = overviewFailedNoData && displayedFrozenOverview !== null;
  const heroPreviousWindow = overviewQuery.isPlaceholderData || showingFrozenAfterFailure;
  const frozenModels = useFrozenRowsPair({
    rows: modelsAdaptedRows,
    canFreeze:
      modelsQuery.data !== undefined && !modelsQuery.isPlaceholderData && !heroPreviousWindow,
    timeRange: requestedTimeRange,
    epoch,
    tier,
    truncated: modelsQuery.data?.truncated ?? false,
    updatedAt: modelsQuery.dataUpdatedAt,
  });
  const modelsShowFrozen =
    frozenModels !== null &&
    (modelsQuery.isPlaceholderData || modelsFailedNoData || heroPreviousWindow);
  const displayedModelsRows =
    modelsShowFrozen && frozenModels ? frozenModels.rows : modelsAdaptedRows;
  const displayedModelsTruncated =
    modelsShowFrozen && frozenModels
      ? frozenModels.truncated
      : (modelsQuery.data?.truncated ?? false);
  // A ranking settled on the new window while the hero is still on the
  // previous one has no frozen pair: hold it in its skeleton (or, after a
  // failed switch / offline pause, render it naming its own window).
  const modelsSettledOnNewWindow = modelsQuery.data !== undefined && !modelsQuery.isPlaceholderData;
  const heroPausedOffline =
    overviewQuery.isPlaceholderData && (overviewQuery.fetchStatus === 'paused' || !online);
  const modelsHeldForHeroWindow =
    overviewQuery.isPlaceholderData &&
    !heroPausedOffline &&
    !modelsShowFrozen &&
    modelsSettledOnNewWindow;
  const modelsShowRequestedScope =
    !modelsShowFrozen &&
    (showingFrozenAfterFailure || heroPausedOffline) &&
    modelsSettledOnNewWindow;
  /** Top models' own failed switch: frozen rows on screen, failure unsaid. */
  const modelsFrozenFailed = modelsShowFrozen && modelsFailedNoData && frozenModels !== null;
  const topModelsRaw = useMemo(
    () =>
      buildRanked(displayedModelsRows, {
        dimension: MODEL_DIMENSION,
        valueColumn: COST_COLUMN,
        limit: MODEL_LIMIT,
        // At a zero grand total every cost ties: rank by tokens and say so.
        tieBreak: 'tokens',
      }),
    [displayedModelsRows]
  );

  /**
   * Whether the server reported spend at all (`buildRanked` folds absence
   * to 0): read from the source rows, some row carried the column.
   */
  const rankingSpendReported = displayedModelsRows.some(
    (row) => readNumber(row, COST_COLUMN) !== null
  );
  const allZeroSpendValues =
    topModelsRaw.length > 0 && topModelsRaw.every((item) => item.value === 0);
  /** True (reported) zero spend: every value is exactly 0. */
  const zeroSpendRanking = allZeroSpendValues && rankingSpendReported;
  /** Spend column absent entirely: the zeros are folds, not measurements. */
  const spendUnreportedRanking = allZeroSpendValues && !rankingSpendReported;

  /**
   * Zero/unreported spend re-values onto the metric that ordered the bars
   * (tokens, else requests). An all-negative ranking keeps its real
   * negative spend values instead.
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
      if (item.key === '__other__') {
        // A half-reported folded tail must not print "0 tok": `tokens > 0`
        // implies a complete pair; fall back to the share percent.
        return item.tokens > 0
          ? `${formatTokens(item.tokens)} tok`
          : item.hasShare
            ? formatPercent(item.share, { decimals: 0 })
            : undefined;
      }
      return item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined;
    },
    [revaluedRanking, rankingRankedByTokens]
  );

  const keyUsage = useMemo(
    () => summarizeKeyUsage(keyUsageInput(keyQuery.data ?? null)),
    [keyQuery.data]
  );
  const balance = useMemo(() => summarizeBalance(creditsQuery.data ?? null), [creditsQuery.data]);

  // Null when no reportable total exists: the tile dashes and the
  // tokens delta suppresses with it.
  const totalTokens = stats?.totalTokens ?? null;

  // Deltas require the settled, window- and epoch-tagged previous pair.
  // Volume deltas are neutral; semantic colour is for cost per request.
  const requestsDelta = deltaForStat(
    previousCoherent &&
      stats &&
      stats.requestsReported &&
      previousStatsForDelta &&
      previousStatsForDelta.requestsReported
      ? boundedDelta(stats.requests, previousStatsForDelta.requests, { minBase: MIN_REQUESTS_BASE })
      : NO_DELTA,
    (previous) => plural(previous, 'request')
  );
  const tokensDelta = deltaForStat(
    previousCoherent && stats && totalTokens !== null && previousTokensForDelta !== null
      ? boundedDelta(totalTokens, previousTokensForDelta, { minBase: MIN_TOKENS_BASE })
      : NO_DELTA,
    (previous) => `${formatTokens(previous)} tok`
  );
  const costPerRequestDelta = deltaForStat(
    previousCoherent &&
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

  // Hide the lifetime figure when it duplicates the widest period figure.
  const showKeyUsageFigure = !(keyUsage.monthly !== null && keyUsage.usage === keyUsage.monthly);
  const keyTrioAllZero = keyUsage.daily === 0 && keyUsage.weekly === 0 && keyUsage.monthly === 0;

  // The empty-window remedy unmounts itself when pressed, dropping
  // screen-reader focus to the top: move focus to the chart section and
  // announce the new state per platform.
  const chartSectionRef = useRef<React.ElementRef<typeof Text>>(null);
  const remedyFocusPendingRef = useRef(false);
  // Separate suppression ref: the remedy effect runs first and clears
  // the focus flag, so this one is consumed by the range-switch effect.
  const suppressGenericAnnounceRef = useRef(false);
  useEffect(() => {
    if (!remedyFocusPendingRef.current || range !== '90d') return;
    remedyFocusPendingRef.current = false;
    const node = chartSectionRef.current ? findNodeHandle(chartSectionRef.current) : null;
    const target = node ?? chartSectionRef.current;
    if (Platform.OS === 'android') {
      try {
        if (chartSectionRef.current != null) {
          AccessibilityInfo.sendAccessibilityEvent(chartSectionRef.current as never, 'focus');
        }
      } catch {
        // Best-effort: the announcement below is the accepted fallback
        // when the event does not land TalkBack focus.
      }
    } else if (Platform.OS === 'web') {
      try {
        (target as { focus?: () => void } | null)?.focus?.();
      } catch {
        // The announcement below still runs.
      }
    } else if (target != null) {
      AccessibilityInfo.setAccessibilityFocus(target as never);
    }
    announce(`Showing ${ninetyDaySentenceLabel()}`);
  }, [range]);

  // Range switches keep the previous window on screen; announce the
  // transition outright, once per flip.
  const wasSwitchingRef = useRef(overviewQuery.isPlaceholderData);
  const prevDisplayedLabelRef = useRef(timeRange.label);
  // Keyed on the range key, not the label: a bucket roll flips
  // placeholder exactly like a switch but must not announce one.
  const lastSettledRangeRef = useRef(range);
  useEffect(() => {
    // Focus-gated: while blurred, return before advancing refs so the
    // transition announces once on regaining focus.
    if (!isFocused) return;
    const wasSwitching = wasSwitchingRef.current;
    wasSwitchingRef.current = overviewQuery.isPlaceholderData;
    const labelChanged = prevDisplayedLabelRef.current !== timeRange.label;
    prevDisplayedLabelRef.current = timeRange.label;
    const rangeChanged = lastSettledRangeRef.current !== range;
    // The remedy already announced this switch; consume suppression
    // before either announce, but still record a successful settle.
    const suppress = suppressGenericAnnounceRef.current;
    if (suppress) suppressGenericAnnounceRef.current = false;
    if (!wasSwitching && overviewQuery.isPlaceholderData) {
      if (!suppress && rangeChanged) {
        announce('Showing previous window while the new range loads');
      }
    } else if (labelChanged && !wasSwitching && !overviewQuery.isPlaceholderData) {
      // A switch served straight from fresh cache never flips placeholder:
      // announce the settled trend directly (not on error or first mount).
      if (!suppress && rangeChanged && !overviewQuery.error) {
        announce(`Now showing the ${timeRange.label} trend`);
      }
      if (rangeChanged && !overviewQuery.error) lastSettledRangeRef.current = range;
    } else if (wasSwitching && !overviewQuery.isPlaceholderData) {
      // A failed switch settles on the retained window: do not announce
      // the new range, and do not record the settled key.
      if (overviewQuery.error) return;
      if (!suppress && rangeChanged) {
        // Name only the settled trend: Top models may still show the old
        // window as placeholder under its own scope.
        announce(`Now showing the ${timeRange.label} trend`);
      }
      if (rangeChanged) lastSettledRangeRef.current = range;
    }
  }, [isFocused, overviewQuery.isPlaceholderData, overviewQuery.error, timeRange.label, range]);

  /**
   * "Refresh failed, cache valid": `error` set while earlier data is still
   * rendered. A retained frozen window/pair also counts as data-present.
   * The newest failure wins; the failed query itself is kept so freshness
   * stamps that query's data.
   */
  const staleFailure = useMemo(() => {
    const failed = [previousQuery, keyQuery, creditsQuery, overviewQuery, modelsQuery, keyListQuery]
      .filter(
        (query) =>
          query.error !== null &&
          (query.data !== undefined ||
            (query === overviewQuery && displayedFrozenOverview !== null) ||
            (query === modelsQuery && modelsFrozenFailed))
      )
      .sort((a, b) => (b.errorUpdatedAt ?? 0) - (a.errorUpdatedAt ?? 0))[0];
    return failed ?? null;
  }, [
    previousQuery,
    keyQuery,
    creditsQuery,
    overviewQuery,
    modelsQuery,
    keyListQuery,
    displayedFrozenOverview,
    modelsFrozenFailed,
  ]);
  const staleError = staleFailure?.error ? toApiError(staleFailure.error) : null;

  const freshness = useMemo(() => {
    const stamps = [
      keyQuery.dataUpdatedAt,
      creditsQuery.dataUpdatedAt,
      overviewQuery.dataUpdatedAt,
      previousQuery.dataUpdatedAt,
      modelsQuery.dataUpdatedAt,
      keyListQuery.dataUpdatedAt,
      // A retained frozen ranking keeps its own settle stamp.
      modelsShowFrozen && frozenModels ? frozenModels.updatedAt : 0,
    ].filter((value): value is number => typeof value === 'number' && value > 0);
    const latest = stamps.length > 0 ? Math.max(...stamps) : null;
    // Stamp the failed query's last success, not a sibling's success.
    const failedStamp = staleFailure?.dataUpdatedAt ?? 0;
    if (staleError && failedStamp > 0) return failedStamp;
    // A failed breakdown switch stamps its frozen pair's own read.
    if (
      staleError &&
      modelsFrozenFailed &&
      frozenModels &&
      staleFailure?.errorUpdatedAt === modelsQuery.errorUpdatedAt
    ) {
      return frozenModels.updatedAt;
    }
    // While the retained window is displayed, stamp its own read.
    if (displayedFrozenOverview) {
      return displayedFrozenOverview.dataUpdatedAt > 0
        ? displayedFrozenOverview.dataUpdatedAt
        : latest;
    }
    return latest;
  }, [
    keyQuery.dataUpdatedAt,
    creditsQuery.dataUpdatedAt,
    overviewQuery.dataUpdatedAt,
    previousQuery.dataUpdatedAt,
    modelsQuery.dataUpdatedAt,
    keyListQuery.dataUpdatedAt,
    modelsShowFrozen,
    frozenModels,
    staleError,
    staleFailure,
    displayedFrozenOverview,
    modelsFrozenFailed,
    modelsQuery.errorUpdatedAt,
  ]);

  /**
   * Total first-load failure: every enabled read errored, nothing cached.
   * One screen-level ErrorState replaces the per-section ones.
   */
  const failureSet = [
    keyQuery,
    ...(canBalance ? [creditsQuery] : []),
    ...(canAnalytics ? [overviewQuery, previousQuery, modelsQuery] : []),
    ...(canManageKeys ? [keyListQuery] : []),
  ];
  // A retained frozen window blocks the wipe.
  const totalFailure =
    connected &&
    !displayedFrozenOverview &&
    failureSet.length > 0 &&
    failureSet.every((query) => query.data === undefined && query.error !== null);
  const firstFailureError = failureSet.find((query) => query.error !== null)?.error;
  const totalFailureError =
    totalFailure && firstFailureError ? toApiError(firstFailureError) : null;

  const openModelLockRef = useRef(0);
  const openModel = useCallback(
    (item: RankedItem) => {
      // The collapsed remainder, blank/`unknown` cells and unsafe ids stay
      // inert (`isPressableModelItem`, the same predicate the rows use):
      // routing them would land on a dead or crashing detail screen.
      if (!isPressableModelItem(item)) return;
      // Double-tap guard: repeats inside 600ms are ignored.
      const now = Date.now();
      if (now - openModelLockRef.current < 600) return;
      openModelLockRef.current = now;
      router.push({ pathname: '/model/[id]', params: { id: item.key } });
    },
    [router]
  );

  // Deps are the icon map and its stamp only (focus/online resolve at
  // the VendorLogo leaf), so row memos survive tab/connectivity flips.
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
          retryKey={providerIconsUpdatedAt}
          transitionMs={0}
        />
      ) : (
        <View style={{ width: 20, height: 20 }} />
      );
    },
    [providerIcons, providerIconsUpdatedAt]
  );

  /* ------------------------------------------------------ no credential -- */

  if (!hydrated) {
    return (
      <Screen testID="overview-checking" contentStyle={FILL}>
        <ScreenTitle title="Overview" />
        <OverviewSkeleton />
      </Screen>
    );
  }

  if (status === 'disconnected' || status === 'invalid') {
    // The shared NoKeyState card: clipboard retry and "Browse models
    // first" compose into the one secondary slot.
    return (
      <Screen testID="overview-connect-prompt">
        <ScreenTitle title="Overview" />
        <NoKeyState
          headline={status === 'invalid' ? NO_KEY_HEADLINES.invalid : NO_KEY_HEADLINES.disconnected}
          copy={
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="callout" tone="secondary">
                {status === 'invalid'
                  ? 'OpenRouter did not accept the stored key, so there is nothing to report. Connect a different key to continue.'
                  : 'OpenRouter has no way to tell this app who you are until it has a key. A Management key unlocks your balance, burn rate and top models; a regular key shows only its own spend and limits. You can browse the public model catalog without one.'}
              </Text>
              {credentialError ? (
                <>
                  <Text variant="caption" tone="tertiary">
                    {credentialError.message}
                  </Text>
                  {credentialError.remedy ? (
                    <Text variant="caption" tone="tertiary">
                      {credentialError.remedy}
                    </Text>
                  ) : null}
                </>
              ) : null}
            </View>
          }
          primaryAction={<Button label="Connect a key" block onPress={pushConnect} />}
          secondaryAction={
            <View style={{ gap: theme.spacing.sm }}>
              {credentialError?.message === CLIPBOARD_CLEAR_ERROR_MESSAGE ? (
                <Button
                  label="Try clearing the clipboard again"
                  variant="secondary"
                  block
                  loading={clipboardRetrying}
                  onPress={() => {
                    setClipboardRetrying(true);
                    void retryClipboardClear()
                      .then((cleared) =>
                        announce(
                          cleared ? CLIPBOARD_CLEARED_MESSAGE : CLIPBOARD_CLEAR_ERROR_MESSAGE
                        )
                      )
                      .finally(() => setClipboardRetrying(false));
                  }}
                />
              ) : null}
              <Button
                label="Browse models first"
                variant="ghost"
                block
                onPress={() => {
                  router.replace('/(tabs)/models');
                }}
              />
            </View>
          }
        />
      </Screen>
    );
  }

  // Nothing renders before the tier is known: every section is gated on it.
  if (!connected) {
    if (credentialError) {
      // Retry is the credential probe (`verify()`) itself, not the batch.
      return (
        <CredentialCheckingGate
          error={credentialError}
          retrying={credentialRetrying}
          refreshBusy={refreshBusy}
          onRetry={() => void retryCredential()}
        />
      );
    }
    return (
      <Screen testID="overview-checking" contentStyle={FILL}>
        <ScreenTitle title="Overview" />
        <OverviewSkeleton />
      </Screen>
    );
  }

  /* ------------------------------------------------------------- screen -- */

  /**
   * Whether the window came back empty, read from the rendered series:
   * every bucket zero means nothing was billed (a refund window is not).
   */
  // `spendUnavailable` is defined with the stats above, where the deltas
  // also read it.
  const seriesEmpty =
    series !== null &&
    !series.hasNonZero &&
    (series.hasValue || (displayedOverviewData?.adaptedRows.length ?? 0) === 0);
  const trimmedOnlyActive = series !== null && series.trimmedBucketValue !== 0;
  // A trimmed period holding only a net credit must not say "shows spend".
  const trimmedBucketIsCredit = series !== null && series.trimmedBucketValue < 0;
  // Net-zero activity: charges and refunds cancelled per bucket while
  // requests happened — reserve "nothing was billed" for zero activity.
  const netZeroSpendWindow =
    seriesEmpty &&
    series !== null &&
    series.hasValue &&
    stats !== null &&
    stats.hasActivity &&
    !stats.isEmpty;
  const trimmedPeriodWord =
    series?.granularity === 'week' ? 'week' : series?.granularity === 'hour' ? 'hour' : 'period';

  // Chart+stats collapse on empty alone; models keeps its own pending/error
  // state below. Top models section gates itself further down.
  const chartStatsEmpty =
    canAnalytics &&
    displayedOverviewData !== undefined &&
    seriesEmpty &&
    !trimmedOnlyActive &&
    stats?.isEmpty === true;

  const creditsSettled = creditsQuery.data !== undefined;
  const keySettled = keyQuery.data !== undefined;
  const overviewSettled = displayedOverviewData !== undefined;
  // A retained frozen ranking counts as settled: after a failed switch its
  // rows are on screen under "Previous window" even though the new key has
  // no data — the section must render those rows, not its ErrorState.
  // An all-free window swaps the chart for a token total, so the section
  // title must not promise spend.
  const showsFreeTokens =
    overviewSettled &&
    series !== null &&
    !spendUnavailable &&
    seriesEmpty &&
    !trimmedOnlyActive &&
    spendFreeStats !== null;
  const spendSectionTitle = showsFreeTokens ? 'Tokens in this window' : 'Spend over time';
  const modelsSettled =
    modelsQuery.data !== undefined || (modelsShowFrozen && frozenModels !== null);

  // Stale sections say "Previous window" in words instead of dimming;
  // only the chart's own fill is muted.

  // A failed switch retains the frozen window and must say so, with a
  // retry. No extra announce: the FreshnessNote flip already speaks it.
  const frozenSwitchFailed = displayedFrozenOverview !== null && overviewFailedNoData;
  const frozenFailureNotice = frozenSwitchFailed ? (
    <PartialNotice
      failedCount={1}
      phrase={`Couldn't load ${requestedTimeRange.label} — showing the previous window`}
      retryAccessibilityLabel="Retry loading the requested window"
      onRetry={() => refetchUnlessWaiting(overviewQuery)}
      busy={overviewQuery.isFetching}
      paused={overviewQuery.fetchStatus === 'paused'}
      alert={false}
      disabledUntil={toApiError(overviewQuery.error).retryAfterUntil}
    />
  ) : null;

  // `previousReadFailedNoData` is computed with the stats above (its
  // transition announce is a hook and must sit before the early returns).
  // Say which it was, inline, with its own retry — distinct from the
  // empty-previous no-delta state, which settles with data and never
  // reaches this branch.
  const previousFailureNotice = previousReadFailedNoData ? (
    <PartialNotice
      failedCount={1}
      phrase="Couldn't load the previous period — comparisons unavailable"
      retryAccessibilityLabel="Retry loading the previous period"
      onRetry={() => refetchUnlessWaiting(previousQuery)}
      busy={previousQuery.isFetching}
      paused={previousQuery.fetchStatus === 'paused'}
      announceOnMount
      disabledUntil={toApiError(previousQuery.error).retryAfterUntil}
    />
  ) : null;

  // Top models' own failed switch: frozen rows stay, failure is said
  // here — unless the hero's notice already covers it.
  const modelsFailureNotice =
    modelsFrozenFailed && !frozenSwitchFailed ? (
      <PartialNotice
        failedCount={1}
        phrase={`Couldn't load ${requestedTimeRange.label} — showing the previous window`}
        retryAccessibilityLabel="Retry loading the top models for the requested window"
        onRetry={() => refetchUnlessWaiting(modelsQuery)}
        busy={modelsQuery.isFetching}
        paused={modelsQuery.fetchStatus === 'paused'}
        // The FreshnessNote flip already announces this; no assertive alert.
        alert={false}
        disabledUntil={toApiError(modelsQuery.error).retryAfterUntil}
      />
    ) : null;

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

  // The memoised caption facts (see `chartCaption` above): the peak's day
  // is suppressed whenever `tieCount > 1`, for the reason given there.
  const { peak, trend, tieCount: peakTies, peakLabel, shape } = chartCaption;
  const chartAccessibilityLabel =
    series && peak
      ? `Spend over time. ${formatMoney(series.windowTotal)} total${series.trimmedPartialBucket && series.trimmedBucketValue !== 0 ? ` including the current ${series.granularity === 'week' ? 'week' : series.granularity === 'hour' ? 'hour' : 'partial period'} to date` : ''}. Peak ${formatMoney(peak.v ?? series.peak)}${peakTies > 1 ? '' : ` ${series.granularity === 'week' ? 'in' : 'on'} ${peakLabel}`}. ${shape}. ${trendWord(trend)}.`
      : undefined;

  const externalFailureNotice = (destination: string) =>
    externalFailure === destination ? (
      <Notice
        tone="warning"
        title="Couldn't open that page"
        body={`Go to ${destination} yourself.`}
        alert
      />
    ) : null;

  // The one-tap remedy for an empty window, offered where the empty panel is
  // — not at the Segmented the reader has already scrolled past.
  const showLast90DaysAction =
    range !== '90d' ? (
      <Button
        label={`Show ${ninetyDaySentenceLabel()}`}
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

  // A retained frozen window (hero pair, or a frozen Top-models ranking
  // alone) blocks the offline wipe exactly as it blocks `totalFailure`:
  // the previous window is on screen and must not be replaced by one
  // ErrorState while the device is merely offline.
  if (
    !online &&
    displayedFrozenOverview === null &&
    !modelsShowFrozen &&
    creditsQuery.data === undefined &&
    keyQuery.data === undefined &&
    overviewQuery.data === undefined &&
    // A retained Top-models ranking or previous read blocks the wipe too.
    modelsQuery.data === undefined &&
    previousQuery.data === undefined &&
    keyListQuery.data === undefined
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
      // The refresh title states the data's age; null leaves it unset.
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
              <CompactQueryError query={creditsQuery} offline />
            ) : creditsQuery.isPending || !creditsQuery.error ? (
              <SkeletonPulse accessibilityLabel="Loading balance">
                <Skeleton height={44} width="55%" />
              </SkeletonPulse>
            ) : (
              <CompactQueryError query={creditsQuery} />
            )
          ) : balance.isExhausted ? (
            <View style={{ gap: theme.spacing.sm }}>
              <MoneyDisplay
                amount={balance.remaining}
                caption={`${formatMoney(balance.used, { compact: false })} of ${formatMoney(balance.purchased, { compact: false })} used`}
              />
              {balance.overageUsd !== null && balance.overageUsd > 0 ? (
                <Text variant="captionStrong" tone="danger">
                  {`${formatMoney(balance.overageUsd, balance.overageUsd >= 0.01 ? { decimals: 2 } : {})} over purchased credits`}
                </Text>
              ) : null}
              {/* Unclamped ratio: exactly-exhausted is warning, over-limit danger. */}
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
            // Reported 0/0: say so in words instead of an empty meter.
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="title1" tone="primary">
                No credits purchased
              </Text>
              {keyUsage.freeModelLimit !== null ? (
                <Text variant="caption" tone="tertiary">
                  {`Free models draw on a daily allowance of ${plural(keyUsage.freeModelLimit, 'request')}.`}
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
            <CompactQueryError query={keyQuery} offline />
          ) : keyQuery.isPending || !keyQuery.error ? (
            <SkeletonPulse accessibilityLabel="Loading key spend">
              <Skeleton height={44} width="55%" />
            </SkeletonPulse>
          ) : (
            <CompactQueryError query={keyQuery} />
          )
        ) : (
          <View style={{ gap: theme.spacing.sm }}>
            <MoneyDisplay
              amount={keyUsage.usage}
              caption="All-time spend on this key — not your account balance"
            />
          </View>
        )}
      </Section>

      {/* ------------------------------------------------- spend over time */}
      {canAnalytics ? (
        chartStatsEmpty ? (
          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title="Spend over time"
                scope={displayedFrozenOverview ? 'Previous window' : undefined}
                titleRef={chartSectionRef}
              />
              {frozenFailureNotice}
              <EmptyPanel
                title="No activity in this window"
                body="Nothing was recorded in this window."
                action={showLast90DaysAction}
              />
            </View>
          </Section>
        ) : (
          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title={spendSectionTitle}
                scope={displayedFrozenOverview ? 'Previous window' : undefined}
                titleRef={chartSectionRef}
              />
              {frozenFailureNotice}
              {!overviewSettled ? (
                overviewQuery.isPending ? (
                  isOfflinePending(overviewQuery.isPending, overviewQuery.fetchStatus, online) ? (
                    <CompactQueryError query={overviewQuery} offline />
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
                  <CompactQueryError
                    query={overviewQuery}
                    busy={overviewQuery.isFetching || previousQuery.isFetching}
                    onRetry={() => {
                      refetchUnlessWaiting(overviewQuery);
                      refetchUnlessWaiting(previousQuery);
                    }}
                  />
                ) : null
              ) : series === null ? null : spendUnavailable ? (
                <EmptyPanel
                  title="Spend was not reported for this window"
                  body="OpenRouter returned activity without a spend figure, so no spend total can be shown."
                />
              ) : seriesEmpty && trimmedOnlyActive && series ? (
                <EmptyPanel
                  title={`Current ${trimmedPeriodWord} to date shows ${trimmedBucketIsCredit ? 'a credit' : 'spend'}`}
                  body={`${formatMoney(series.trimmedBucketValue)} in the current partial ${trimmedPeriodWord} — completed periods show no spend in this window.`}
                />
              ) : seriesEmpty ? (
                spendFreeStats ? (
                  // Free but active: tokens take the chart's display slot.
                  <Surface
                    level="base"
                    padding={theme.spacing.lg}
                    style={{ gap: theme.spacing.xs }}
                  >
                    <Text variant="overline" tone="tertiary">
                      Tokens
                    </Text>
                    {/* Gated on `totalTokens !== null` like the Tokens tile. */}
                    <Text
                      variant="display"
                      accessibilityLabel={
                        spendFreeStats.totalTokens !== null
                          ? plural(spendFreeStats.totalTokens, 'token')
                          : 'Tokens not reported'
                      }
                    >
                      {formatTokens(spendFreeStats.totalTokens)}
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
                ) : netZeroSpendWindow ? (
                  <EmptyPanel
                    title="No net spend in this window"
                    body="Charges and refunds cancelled out in this window."
                    action={showLast90DaysAction}
                  />
                ) : (
                  <EmptyPanel
                    title="No spend recorded"
                    body="Nothing was billed in this window."
                    action={showLast90DaysAction}
                  />
                )
              ) : (
                <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.sm }}>
                  <TimeSeriesChart
                    timestamps={chartTimestamps}
                    values={chartValues}
                    granularity={series.granularity}
                    valueKind="money"
                    accessibilityLabel={chartAccessibilityLabel}
                    color={overviewQuery.isPlaceholderData ? theme.colors.textTertiary : undefined}
                  />
                  <Text variant="caption" tone="tertiary">
                    {[
                      `${formatMoney(series.windowTotal)} total`,
                      shape,
                      `~${formatMoney(dailyMean(series, timeRange))}/day`,
                      // Sighted readers get the peak/trend facts here too.
                      peak
                        ? `peak ${formatMoney(peak.v ?? series.peak)}${peakTies > 1 ? '' : ` ${series.granularity === 'week' ? 'in' : 'on'} ${peakLabel}`}`
                        : null,
                      trendWord(trend),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  {/* No range micro line: axis + freshness suffix carry it. */}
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
      {/* Offline-pending is excluded from the gate: the chart owns that error. */}
      {canAnalytics &&
      !chartStatsEmpty &&
      (overviewSettled || overviewQuery.isPending) &&
      !isOfflinePending(overviewQuery.isPending, overviewQuery.fetchStatus, online) ? (
        <Section>
          <View style={{ gap: theme.spacing.md }}>
            <SectionHeader
              title="This period"
              scope={displayedFrozenOverview ? 'Previous window' : undefined}
            />
            {!overviewSettled ? (
              // Pending: skeleton. Failed/offline: the chart section owns
              // the one ErrorState for this shared read.
              overviewQuery.isPending ? (
                isOfflinePending(
                  overviewQuery.isPending,
                  overviewQuery.fetchStatus,
                  online
                ) ? null : (
                  <SkeletonStats count={4} wrap accessibilityLabel="Loading this period" />
                )
              ) : null
            ) : (
              <>
                {previousFailureNotice}
                {stats === null ? null : (
                  <Surface level="base" padding={theme.spacing.lg}>
                    <View style={[styles.grid, { gap: theme.spacing.lg }]}>
                      <Stat
                        label="Requests"
                        reserveDeltaSlot
                        reserveLabelLines
                        reserveValueLines
                        reserveDetailSlot
                        value={stats.requestsReported ? formatInteger(stats.requests) : '—'}
                        delta={requestsDelta.delta}
                        deltaTone="neutral"
                        detail={
                          stats.requestsReported ? requestsDelta.detail : 'Requests not reported'
                        }
                        style={styles.cell}
                      />
                      <Stat
                        label="Tokens"
                        reserveDeltaSlot
                        reserveLabelLines
                        reserveValueLines
                        reserveDetailSlot
                        value={formatTokens(totalTokens)}
                        delta={tokensDelta.delta}
                        deltaTone="neutral"
                        detail={totalTokens !== null ? tokensDelta.detail : 'Tokens not reported'}
                        style={styles.cell}
                      />
                      <Stat
                        label="Cost per request"
                        reserveDeltaSlot
                        reserveLabelLines
                        reserveValueLines
                        reserveDetailSlot
                        value={
                          spendUnavailable ? formatMoney(null) : formatMoney(stats.costPerRequest)
                        }
                        delta={costPerRequestDelta.delta}
                        deltaTone="semantic"
                        higherIsBetter={false}
                        detail={
                          spendUnavailable
                            ? 'Spend not reported'
                            : (costPerRequestDelta.detail ??
                              (spendFreeStats ? 'All requests free' : undefined))
                        }
                        style={styles.cell}
                      />
                      <Stat
                        label="Reasoning share"
                        reserveDeltaSlot
                        reserveLabelLines
                        reserveValueLines
                        reserveDetailSlot
                        value={
                          stats.reasoningShare !== null
                            ? formatPercent(stats.reasoningShare, { decimals: 0 })
                            : '—'
                        }
                        detail={
                          stats.reasoningShare !== null
                            ? `of ${formatTokens(stats.completionTokens)} output`
                            : stats.completionTokens > 0
                              ? 'Reasoning not reported'
                              : completionReportedOnScreen
                                ? 'No output tokens'
                                : 'Output tokens not reported'
                        }
                        style={styles.cell}
                      />
                    </View>
                    {displayedOverviewData?.truncated ? <TruncationNote /> : null}
                  </Surface>
                )}
              </>
            )}
          </View>
        </Section>
      ) : null}

      {/* ------------------------------------- keys to watch / key limits */}
      {/* "Key limits", not "This key": the hero already shows that spend. */}
      {canManageKeys ? (
        <KeysToWatch query={keyListQuery} online={online} />
      ) : (
        <Section>
          <SectionHeader title="Key limits" />
          {!keySettled ? (
            isOfflinePending(keyQuery.isPending, keyQuery.fetchStatus, online) ? (
              <CompactQueryError query={keyQuery} offline />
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
              <CompactQueryError query={keyQuery} />
            )
          ) : (
            <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
              <View style={styles.spread}>
                <Text variant="bodyStrong" numberOfLines={2} style={styles.spreadText}>
                  {keyLabel ?? 'Connected key'}
                </Text>
                {showKeyUsageFigure && keyUsage.usage !== null ? (
                  <Text
                    variant="callout"
                    tone="secondary"
                    tabular
                    style={styles.spreadValue}
                    accessibilityLabel={`Lifetime spend ${formatMoney(keyUsage.usage)}`}
                  >
                    {formatMoney(keyUsage.usage)}
                  </Text>
                ) : null}
              </View>

              {keyUsage.isUncapped ? (
                <>
                  {/* The sentence is the consequence; the meter states the cap fact. */}
                  <Text variant="caption" tone="secondary">
                    {keyUsage.isFreeTier
                      ? "A runaway loop burns through today's free allowance instead of your credits."
                      : 'A runaway loop bills the account until you notice.'}
                  </Text>
                  {/* No track for "no limit": label + "No limit" is the statement. */}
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

              {/* Free-model counter from `/key`: same mini-meter as the spend cap. */}
              {keyUsage.freeModelLimit !== null ? (
                <View style={{ gap: theme.spacing.xs }}>
                  {/* Hidden from AT when the meter renders (its label carries the count). */}
                  <View
                    style={styles.spread}
                    accessibilityElementsHidden={freeModelUsedFraction !== null}
                    importantForAccessibility={
                      freeModelUsedFraction !== null ? 'no-hide-descendants' : undefined
                    }
                    {...(freeModelUsedFraction !== null && Platform.OS === 'web'
                      ? ({ 'aria-hidden': true } as Record<string, unknown>)
                      : null)}
                  >
                    <Text variant="caption" tone="secondary" style={styles.spreadText}>
                      Free-model requests today
                    </Text>
                    <Text variant="captionStrong" tabular style={styles.spreadValue}>
                      {keyUsage.freeModelRemaining !== null
                        ? `${formatInteger(keyUsage.freeModelRemaining)} of ${formatInteger(
                            keyUsage.freeModelLimit
                          )} left`
                        : `${formatInteger(keyUsage.freeModelLimit)} allowance`}
                    </Text>
                  </View>
                  {freeModelUsedFraction !== null && keyUsage.freeModelRemaining !== null ? (
                    // No visible caption: it would print the label twice.
                    <ProgressMeter
                      value={freeModelUsedFraction}
                      tone={consumptionTone(freeModelUsedFraction)}
                      accessibilityLabel={`Free-model requests today, ${formatInteger(keyUsage.freeModelRemaining)} of ${formatInteger(keyUsage.freeModelLimit)} left`}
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
                  {[
                    { label: 'Today', detail: 'UTC day', value: keyUsage.daily },
                    { label: 'This week', detail: 'UTC week', value: keyUsage.weekly },
                    { label: 'This month', detail: 'UTC month', value: keyUsage.monthly },
                  ].map((stat) => (
                    <Stat
                      key={stat.label}
                      label={stat.label}
                      detail={stat.detail}
                      value={formatMoney(stat.value)}
                      align="left"
                      reserveLabelLines
                      reserveValueLines
                      reserveDetailSlot
                      style={styles.keyStat}
                    />
                  ))}
                </View>
              )}
            </Surface>
          )}
        </Section>
      )}

      {/* One combined gate, after the content a regular key *can* use. */}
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
              scope={
                modelsShowFrozen || modelsQuery.isPlaceholderData
                  ? 'Previous window'
                  : modelsShowRequestedScope
                    ? requestedTimeRange.label
                    : undefined
              }
            />
            {!modelsSettled ? (
              modelsQuery.isPending ? (
                isOfflinePending(modelsQuery.isPending, modelsQuery.fetchStatus, online) ? (
                  <CompactQueryError
                    query={modelsQuery}
                    offline
                    onRetry={() => {
                      refetchUnlessWaiting(overviewQuery);
                      refetchUnlessWaiting(previousQuery);
                      refetchUnlessWaiting(modelsQuery);
                    }}
                  />
                ) : (
                  <SkeletonBars rows={3} accessibilityLabel="Loading top models" />
                )
              ) : modelsQuery.error ? (
                <CompactQueryError
                  query={modelsQuery}
                  onRetry={() => {
                    refetchUnlessWaiting(overviewQuery);
                    refetchUnlessWaiting(previousQuery);
                    refetchUnlessWaiting(modelsQuery);
                  }}
                />
              ) : null
            ) : modelsHeldForHeroWindow ? (
              // Ranking settled on the new window, hero still pending: hold
              // in skeleton rather than mixing two windows.
              <SkeletonBars rows={3} accessibilityLabel="Loading top models" />
            ) : topModelsRaw.length === 0 ? (
              <EmptyPanel
                title="No models recorded in this window"
                body="No spend or requests were recorded for any model in this window."
              />
            ) : (
              <View style={{ gap: theme.spacing.md }}>
                {modelsFailureNotice}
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
                  isItemPressable={isPressableModelItem}
                  leading={renderModelLeading}
                  maxRows={MODEL_LIMIT + 1}
                  accessibilityLabel="Top models"
                  accessibilityHint="Opens the model detail page"
                />
                {displayedModelsTruncated ? <TruncationNote /> : null}
              </View>
            )}
          </View>
        </Section>
      ) : null}
    </Screen>
  );
}

/** Remedy row (set a limit, add credits): sunken pressable with chevron. */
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
  // Selection haptic on the accepted press (native no-op on web).
  const handlePress = () => {
    void haptics.selection();
    onPress();
  };
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={label}
      accessibilityHint={hint}
      onPress={handlePress}
      {...(Platform.OS === 'web'
        ? ({
            // Web Enter activation, exactly once (RNW suppresses keyup).
            onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
              if (e.key !== 'Enter' || e.repeat) return;
              e.preventDefault?.();
              handlePress();
            },
          } as Record<string, unknown>)
        : null)}
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        styles.remedyRow,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
        {
          minHeight: 44,
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
          borderRadius: theme.radius.md,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: theme.spacing.xs,
          // Pressed fill must be visible against the sunken ground.
          backgroundColor:
            pressed || hovered ? theme.colors.surfacePressedSunken : theme.colors.surfaceSunken,
        },
      ]}
    >
      {/* No line cap: the URL label needs its lines at large Dynamic Type. */}
      <Text variant="captionStrong" tone="accent" style={styles.remedyText}>
        {label}
      </Text>
      <RowChevron size={16} tone="tertiary" />
    </Pressable>
  );
}

/** Shown when a read reports `metadata.truncated`: state the capped total. */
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
  // Cells flex at 47% so two columns survive to ~280dp.
  cell: { flexBasis: '47%', flexGrow: 1, minWidth: 0 },
  spread: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  // Logical margin: in RTL a physical margin would collapse the gutter.
  spreadText: { flexShrink: 1, minWidth: 0, marginEnd: 12 },
  // The figure never shrinks, so the label wraps at large Dynamic Type.
  spreadValue: { flexShrink: 0 },
  remedyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  remedyText: { flexShrink: 1 },
  // Basis+grow (not a fixed third) so the money trio fits at 360dp.
  keyStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  keyStat: { flexGrow: 1, flexBasis: 88, minWidth: 0 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 12 },
  noteText: { flex: 1 },
});
