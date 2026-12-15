/**
 * Usage tab: the only screen built on POST /analytics/query. It requires a
 * Management key (`analytics.query`), rows arrive with dynamic column names
 * normalised by `adaptRows`, and a truncated result must be surfaced because
 * derived totals then understate real usage.
 */
import { useIsFocused, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Platform, findNodeHandle, StyleSheet, View } from 'react-native';

import { DonutChart, RankedBars, TimeSeriesChart } from '../../components/charts';
import { isPressableModelItem } from '../../components/charts/DonutChart';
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
  PartialNotice,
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

import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import { isSafeIdentifier } from '../../lib/api/openrouter';
import {
  adaptRows,
  DIMENSIONS,
  METRICS,
  readNumber,
  type AnalyticsRow,
} from '../../lib/analytics/rows';
import {
  buildRanked,
  buildTimeSeries,
  collapseRanked,
  describeShape,
  peakInfo,
  plottableValues,
  type RankedItem,
  trendDirection,
  trendWord,
} from '../../lib/analytics/series';
import { summarizeRows } from '../../lib/analytics/summary';
import {
  buildTimeRange,
  formatBucketReadout,
  formatLastUpdated,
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
  REFETCH_INTERVALS,
  settleOrPaused,
  useAnalytics,
  useAnalyticsMeta,
  useNowBucket,
  useProviderIconsWithMeta,
} from '../../hooks/queries';
import { useIsAppActive, useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import { useAnalyticsRangeStore } from '../../state/analyticsRange';
import {
  CLIPBOARD_CLEARED_MESSAGE,
  CLIPBOARD_CLEAR_ERROR_MESSAGE,
  useCan,
  useCredentialEpoch,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../../state/credential';
import { useTheme } from '../../theme/ThemeProvider';

type MetricKey = 'spend' | 'requests' | 'tokens' | 'latency';

// Candidates resolved against /analytics/meta; first advertised wins.
interface MetricDef {
  label: string;

  candidates: readonly string[];
  format: (value: number) => string;

  aggregate: 'total' | 'mean';

  explain: string;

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

const RANGE_SEGMENTS = RANGE_OPTIONS.map((r) => ({
  value: r.key,
  label: r.shortLabel,
  spokenLabel: `${r.shortLabel} — ${r.label}`,
}));

// Folded remainder row included: callers pass BAR_LIMIT + 1.
const BAR_LIMIT = 8;

// Latency and the provider dimension cap at 31-day windows.
const LONG_RANGE_CAP_MS = 31 * 86_400_000;

const RANGE_ORDER: readonly RangeKey[] = ['24h', '7d', '30d', '90d'];

const MODEL_LOGO_SIZE = 20;

function bucketWord(granularity: 'hour' | 'day' | 'week'): string {
  return granularity === 'hour' ? 'hour' : granularity === 'week' ? 'week' : 'day';
}

function plural(word: string, count: number): string {
  return `${word}${count === 1 ? '' : 's'}`;
}

// Every refresh path honours the server-named Retry-After wait.
function retryAfterWaiting(error: unknown): boolean {
  if (!error) return false;
  return retryAfterRemainingMs(toApiError(error)) > 0;
}

// Absent spend folds to 0 in buildRanked, so read reported-ness from the source rows.
function rowsReportSpend(rows: readonly AnalyticsRow[], spendColumn: string): boolean {
  const candidates = spendColumn
    ? [spendColumn, ...METRIC_DEFS.spend.candidates]
    : METRIC_DEFS.spend.candidates;
  return rows.some((row) => candidates.some((candidate) => readNumber(row, candidate) !== null));
}

// At a measured $0, order bars by tokens/requests instead of spend.
function revalueZeroSpend(
  bars: readonly RankedItem[],
  primary: 'tokens' | 'requestCount',
  spendReported: boolean
): { items: RankedItem[]; metric: 'tokens' | 'requests' | null } {
  if (!spendReported) return { items: [...bars], metric: null };
  if (bars.length === 0 || bars[0]?.hasShare !== false) return { items: [...bars], metric: null };
  if (!bars.every((i) => i.value === 0)) return { items: [...bars], metric: null };
  const primaryTotal = bars.reduce((s, i) => s + i[primary], 0);
  const metric: 'tokens' | 'requests' =
    primary === 'requestCount' || primaryTotal <= 0 ? 'requests' : 'tokens';
  const items = bars.map((i) => ({ ...i, value: metric === 'tokens' ? i.tokens : i.requestCount }));
  return { items, metric };
}

// Drop empty/unadvertised metrics so breakdown requests stay well-formed.
function sanitizeBreakdownMetrics(
  wanted: readonly string[],
  knownMetrics: ReadonlySet<string> | null
): string[] {
  const supported = knownMetrics
    ? wanted.filter((c) => c.length > 0 && knownMetrics.has(c))
    : wanted.filter((c) => c.length > 0);
  return [...new Set(supported)];
}

// Header scope token: previous window, requested window, or settled (no token).
function sectionScope(
  showFrozen: boolean,
  isPlaceholder: boolean,
  showRequested: boolean,
  range: TimeRange
): { scope?: string; spokenScope?: string } {
  return {
    scope:
      showFrozen || isPlaceholder
        ? 'Previous window'
        : showRequested
          ? range.shortLabel
          : undefined,
    spokenScope: !showFrozen && !isPlaceholder && showRequested ? range.label : undefined,
  };
}

function formatRankedValue(metric: 'tokens' | 'requests' | null, value: number): string {
  return metric === 'tokens'
    ? formatTokens(value)
    : metric
      ? formatInteger(value)
      : formatMoney(value);
}

function formatRankedDetail(metric: 'tokens' | 'requests' | null, item: RankedItem) {
  return metric
    ? item.requestCount > 0
      ? `${formatInteger(item.requestCount)} req`
      : undefined
    : rankedDetail(item, item.tokens > 0 ? `${formatTokens(item.tokens)} tok` : undefined);
}

function rankedDetail(item: RankedItem, secondary: string | undefined): string | undefined {
  const parts = [item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined, secondary];
  const kept = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return kept.length > 0 ? kept.join(' · ') : undefined;
}

// Last settled rows+window, retained through a failed switch or bucket roll.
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

// Leaf subscribing to isRevalidating so probe flips do not re-render the screen.
function CredentialCheckingGate({
  error,
  retrying,
  onRetry,
}: {
  error: ApiError;
  retrying: boolean;
  onRetry: () => void;
}) {
  const verifying = useCredentialStore((s) => s.isRevalidating);
  const busy = retrying || verifying;
  return (
    <Screen
      testID="usage-screen"
      onRefresh={onRetry}
      refreshing={busy}
      refreshDisabledUntil={error.retryAfterUntil}
      refreshTitle={undefined}
    >
      <ScreenTitle title="Usage" />
      <ErrorState error={error} onRetry={onRetry} busy={busy} />
    </Screen>
  );
}

function OfflineState({ paused }: { paused: boolean }) {
  return (
    <ErrorState
      compact
      announceOnMount
      error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
      paused={paused}
    />
  );
}

function NoSpendSplit() {
  return (
    <EmptyState
      compact
      title="No spend to split"
      body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
    />
  );
}

export default function UsageScreen() {
  const theme = useTheme();
  const router = useRouter();

  const tier = useCredentialTier();
  const connected = useIsConnected();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialHydrated = useCredentialStore((s) => s.hydrated);
  const credentialError = useCredentialStore((s) => s.error);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const retryClipboardClear = useCredentialStore((s) => s.retryClipboardClear);
  const canQuery = useCan('analytics.query');

  const warm = useTabWarm();
  const online = useIsOnline();
  const queriesEnabled = canQuery && connected && warm;

  const range = useAnalyticsRangeStore((state) => state.usageRange);
  const setRangeForScope = useAnalyticsRangeStore((state) => state.setRange);
  const setRange = useCallback(
    (next: RangeKey) => {
      setRangeForScope('usage', next);
    },
    [setRangeForScope]
  );

  const isFocused = useIsFocused();

  const appActive = useIsAppActive();
  const connectPushedRef = useRef(false);
  const connectWasFocusedRef = useRef(isFocused);
  useEffect(() => {
    if (isFocused && !connectWasFocusedRef.current) {
      connectPushedRef.current = false;
    }
    connectWasFocusedRef.current = isFocused;
  }, [isFocused]);
  const pushConnectManagement = useCallback(() => {
    if (connectPushedRef.current) return;
    connectPushedRef.current = true;
    router.push({ pathname: '/connect', params: { intent: 'management' } });
  }, [router]);

  const [metric, setMetric] = useState<MetricKey>('spend');
  const [refreshing, setRefreshing] = useState(false);

  const credentialRetryInFlightRef = useRef(false);
  const [credentialRetrying, setCredentialRetrying] = useState(false);
  const [clipboardRetrying, setClipboardRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (credentialRetryInFlightRef.current) return;

    if (credentialError && retryAfterRemainingMs(credentialError) > 0) return;
    credentialRetryInFlightRef.current = true;
    setCredentialRetrying(true);
    try {
      await verifyCredential();
    } finally {
      credentialRetryInFlightRef.current = false;
      setCredentialRetrying(false);
    }
  }, [verifyCredential, credentialError]);

  const bucket = useNowBucket(range, queriesEnabled);
  const timeRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);

  const within31Days = timeRange.end.getTime() - timeRange.start.getTime() <= LONG_RANGE_CAP_MS;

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

      tokens:
        pick(METRIC_DEFS.tokens.candidates) ||
        (knownMetrics?.has('tokens_prompt') && knownMetrics?.has('tokens_completion')
          ? 'tokens_total'
          : ''),
      latency: pick(METRIC_DEFS.latency.candidates),
    };
  }, [knownMetrics]);

  const rankingTokenMetrics = useMemo((): string[] => {
    const wanted = ['tokens_prompt', 'tokens_completion'];
    if (!knownMetrics) return wanted;
    const advertised = wanted.filter((column) => knownMetrics.has(column));
    if (advertised.length > 0) return advertised;

    return knownMetrics.has('tokens_total') ? ['tokens_total'] : advertised;
  }, [knownMetrics]);

  const epoch = useCredentialEpoch();
  const metaEpisode = `${epoch}:${tier ?? 'none'}`;
  const metaSettled = metaQuery.isSuccess || metaQuery.isError;
  const [metaFallbackReleased, setMetaFallbackReleased] = useState(false);
  const [metaFallbackEpisode, setMetaFallbackEpisode] = useState(metaEpisode);
  if (metaFallbackEpisode !== metaEpisode) {
    setMetaFallbackEpisode(metaEpisode);
    setMetaFallbackReleased(false);
  }
  useEffect(() => {
    if (!queriesEnabled || metaSettled || metaFallbackReleased) return;
    const fallback = setTimeout(() => setMetaFallbackReleased(true), 3_000);
    return () => clearTimeout(fallback);
  }, [queriesEnabled, metaSettled, metaFallbackReleased, metaEpisode]);
  // Series waits for meta (3s fallback) so columns do not renegotiate and double-fire.
  const metaGateOpen = metaSettled || metaFallbackReleased;

  const seriesMetrics = useMemo(() => {
    const wanted = [
      columns.spend,
      columns.requests,
      columns.tokens,
      'tokens_prompt',
      'tokens_completion',
      'reasoning_tokens',

      METRICS.byokUsage,
      ...(within31Days ? [columns.latency] : []),
    ].filter((c): c is string => c.length > 0);
    const supported = knownMetrics ? wanted.filter((c) => knownMetrics.has(c)) : wanted;

    return supported.length > 0 ? supported : wanted;
  }, [columns, knownMetrics, within31Days]);

  const seriesQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: seriesMetrics,

    enabled: queriesEnabled && metaGateOpen,
    limit: 2000,
  });

  const latchEpisode = metaEpisode;
  const [breakdownsReady, setBreakdownsReady] = useState(false);
  const [latchEpisodeSeen, setLatchEpisodeSeen] = useState(latchEpisode);

  const [latchSeriesStamp, setLatchSeriesStamp] = useState(0);
  const seriesLatchStamp = Math.max(
    seriesQuery.dataUpdatedAt || 0,
    seriesQuery.errorUpdatedAt || 0
  );

  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setBreakdownsReady(false);
    setLatchSeriesStamp(0);
  }
  if (!breakdownsReady && seriesLatchStamp > latchSeriesStamp) setBreakdownsReady(true);

  const latchForeground = isFocused && appActive;
  const [latchWasForeground, setLatchWasForeground] = useState(latchForeground);
  if (latchForeground !== latchWasForeground) {
    const returning = latchForeground && !latchWasForeground;
    setLatchWasForeground(latchForeground);
    if (returning && breakdownsReady) {
      const seriesUpdatedAt = seriesQuery.dataUpdatedAt;
      const seriesStale =
        seriesUpdatedAt === 0 ||
        // eslint-disable-next-line react-hooks/purity -- a focus edge is an external event; the read is stable for the frame it adjusts (the Overview latch precedent)
        Date.now() - seriesUpdatedAt > REFETCH_INTERVALS.live;
      if (seriesStale) {
        setBreakdownsReady(false);
        setLatchSeriesStamp(seriesLatchStamp);
      }
    }
  }
  useEffect(() => {
    if (!queriesEnabled || breakdownsReady) return;
    const fallback = setTimeout(() => setBreakdownsReady(true), 3_000);
    return () => clearTimeout(fallback);
  }, [queriesEnabled, breakdownsReady, latchEpisode]);

  // Breakdowns stagger behind the series settle (3s fallback).
  const breakdownsEnabled = queriesEnabled && breakdownsReady && metaGateOpen;

  const { icons: providerIcons, dataUpdatedAt: providerIconsUpdatedAt } =
    useProviderIconsWithMeta(breakdownsEnabled);

  const breakdownMetrics = useMemo(
    () =>
      sanitizeBreakdownMetrics(
        [columns.spend, columns.requests, METRICS.byokUsage, ...rankingTokenMetrics],
        knownMetrics
      ),
    [columns.spend, columns.requests, rankingTokenMetrics, knownMetrics]
  );
  const keyBreakdownMetrics = useMemo(
    () =>
      sanitizeBreakdownMetrics([columns.spend, columns.requests, METRICS.byokUsage], knownMetrics),
    [columns.spend, columns.requests, knownMetrics]
  );

  // Rankings are whole-window rows: no granularity, or the cap applies per bucket.
  const modelQuery = useAnalytics({
    tier,
    range,
    timeRange,

    metrics: breakdownMetrics,
    dimensions: [DIMENSIONS.model],
    orderBy: columns.spend ? { field: columns.spend, direction: 'desc' } : undefined,

    granular: false,
    enabled: breakdownsEnabled && columns.spend.length > 0,
    limit: 200,
  });

  const providerQuery = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: breakdownMetrics,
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
    metrics: keyBreakdownMetrics,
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
        .filter((q) => q.isEnabled && !retryAfterWaiting(q.error))
        .map((q) => q.refetch());
      await settleOrPaused(queryClient, tasks);
    } finally {
      refreshInFlightRef.current = false;
      setRefreshing(false);
    }
  }, [queryClient, seriesQuery, modelQuery, providerQuery, keyQuery, metaQuery]);

  const backgroundRefreshing = [seriesQuery, modelQuery, providerQuery, keyQuery, metaQuery].some(
    (q) => q.isFetching && q.data !== undefined && !q.isPlaceholderData
  );
  const screenRefreshing = refreshing || backgroundRefreshing;

  const seriesRows = useMemo(() => adaptRows(seriesQuery.data?.rows ?? []), [seriesQuery.data]);
  const modelRows = useMemo(() => adaptRows(modelQuery.data?.rows ?? []), [modelQuery.data]);
  const providerRows = useMemo(
    () => adaptRows(providerQuery.data?.rows ?? []),
    [providerQuery.data]
  );
  const keyRows = useMemo(() => adaptRows(keyQuery.data?.rows ?? []), [keyQuery.data]);

  // Frozen previous window displayed while switching or after a failed switch.
  const [frozenSeries, setFrozenSeries] = useState<{
    rows: AnalyticsRow[];
    timeRange: TimeRange;
    epoch: number;
    tier: string | null;
    truncated: boolean;
    updatedAt: number;
  } | null>(null);
  if (frozenSeries && (frozenSeries.epoch !== epoch || frozenSeries.tier !== tier)) {
    setFrozenSeries(null);
  }
  if (
    !seriesQuery.isPlaceholderData &&
    seriesQuery.data !== undefined &&
    frozenSeries?.rows !== seriesRows &&
    (frozenSeries === null || frozenSeries.epoch === epoch)
  ) {
    setFrozenSeries({
      rows: seriesRows,
      timeRange,
      epoch,
      tier,

      truncated: seriesQuery.data?.truncated ?? false,
      updatedAt: seriesQuery.dataUpdatedAt,
    });
  }
  const seriesFailedNoData = seriesQuery.data === undefined && seriesQuery.error !== null;
  const displayedFrozenSeries =
    frozenSeries &&
    frozenSeries.epoch === epoch &&
    frozenSeries.tier === tier &&
    (seriesQuery.isPlaceholderData || seriesFailedNoData)
      ? frozenSeries
      : null;
  const displayedRange = displayedFrozenSeries ? displayedFrozenSeries.timeRange : timeRange;
  const displayedSeriesRows = displayedFrozenSeries ? displayedFrozenSeries.rows : seriesRows;

  const showingFrozenAfterFailure = seriesFailedNoData && displayedFrozenSeries !== null;
  const isWeeklyRange = displayedRange.granularity === 'week';

  const heroPreviousWindow = seriesQuery.isPlaceholderData || showingFrozenAfterFailure;
  const displayedWithin31Days =
    displayedRange.end.getTime() - displayedRange.start.getTime() <= LONG_RANGE_CAP_MS;
  const modelFailedNoData = modelQuery.data === undefined && modelQuery.error !== null;
  const providerFailedNoData = providerQuery.data === undefined && providerQuery.error !== null;
  const keyFailedNoData = keyQuery.data === undefined && keyQuery.error !== null;
  const frozenModel = useFrozenRowsPair({
    rows: modelRows,
    canFreeze:
      modelQuery.data !== undefined && !modelQuery.isPlaceholderData && !heroPreviousWindow,
    timeRange,
    epoch,
    tier,
    truncated: modelQuery.data?.truncated ?? false,
    updatedAt: modelQuery.dataUpdatedAt,
  });
  const frozenProvider = useFrozenRowsPair({
    rows: providerRows,
    canFreeze:
      providerQuery.data !== undefined && !providerQuery.isPlaceholderData && !heroPreviousWindow,
    timeRange,
    epoch,
    tier,
    truncated: providerQuery.data?.truncated ?? false,
    updatedAt: providerQuery.dataUpdatedAt,
  });
  const frozenKey = useFrozenRowsPair({
    rows: keyRows,
    canFreeze: keyQuery.data !== undefined && !keyQuery.isPlaceholderData && !heroPreviousWindow,
    timeRange,
    epoch,
    tier,
    truncated: keyQuery.data?.truncated ?? false,
    updatedAt: keyQuery.dataUpdatedAt,
  });
  const modelShowFrozen =
    frozenModel !== null &&
    (modelQuery.isPlaceholderData || modelFailedNoData || heroPreviousWindow);
  const providerShowFrozen =
    frozenProvider !== null &&
    (providerQuery.isPlaceholderData || providerFailedNoData || heroPreviousWindow);
  const keyShowFrozen =
    frozenKey !== null && (keyQuery.isPlaceholderData || keyFailedNoData || heroPreviousWindow);

  const modelSettledOnNewWindow = modelQuery.data !== undefined && !modelQuery.isPlaceholderData;
  const providerSettledOnNewWindow =
    providerQuery.data !== undefined && !providerQuery.isPlaceholderData;
  const keySettledOnNewWindow = keyQuery.data !== undefined && !keyQuery.isPlaceholderData;

  const heroPausedOffline =
    seriesQuery.isPlaceholderData && (seriesQuery.fetchStatus === 'paused' || !online);
  const modelHeldForHeroWindow =
    seriesQuery.isPlaceholderData &&
    !heroPausedOffline &&
    !modelShowFrozen &&
    modelSettledOnNewWindow;
  const providerHeldForHeroWindow =
    seriesQuery.isPlaceholderData &&
    !heroPausedOffline &&
    !providerShowFrozen &&
    providerSettledOnNewWindow;
  const keyHeldForHeroWindow =
    seriesQuery.isPlaceholderData && !heroPausedOffline && !keyShowFrozen && keySettledOnNewWindow;
  const modelShowRequestedScope =
    !modelShowFrozen && (showingFrozenAfterFailure || heroPausedOffline) && modelSettledOnNewWindow;
  const providerShowRequestedScope =
    !providerShowFrozen &&
    (showingFrozenAfterFailure || heroPausedOffline) &&
    providerSettledOnNewWindow;
  const keyShowRequestedScope =
    !keyShowFrozen && (showingFrozenAfterFailure || heroPausedOffline) && keySettledOnNewWindow;

  const modelFrozenFailed = modelShowFrozen && modelFailedNoData && frozenModel !== null;
  const providerFrozenFailed =
    providerShowFrozen && providerFailedNoData && frozenProvider !== null;
  const keyFrozenFailed = keyShowFrozen && keyFailedNoData && frozenKey !== null;
  const displayedModelRows = modelShowFrozen && frozenModel ? frozenModel.rows : modelRows;
  const displayedProviderRows =
    providerShowFrozen && frozenProvider ? frozenProvider.rows : providerRows;
  const displayedKeyRows = keyShowFrozen && frozenKey ? frozenKey.rows : keyRows;
  const displayedModelTruncated =
    modelShowFrozen && frozenModel ? frozenModel.truncated : (modelQuery.data?.truncated ?? false);
  const displayedProviderTruncated =
    providerShowFrozen && frozenProvider
      ? frozenProvider.truncated
      : (providerQuery.data?.truncated ?? false);
  const displayedKeyTruncated =
    keyShowFrozen && frozenKey ? frozenKey.truncated : (keyQuery.data?.truncated ?? false);

  const def = METRIC_DEFS[metric];
  const metricColumn = columns[metric];

  const series = useMemo(
    () =>
      buildTimeSeries(displayedSeriesRows, {
        valueColumn: metricColumn,

        range: displayedRange,

        weightColumn:
          def.aggregate === 'mean' && columns.requests.length > 0 ? columns.requests : undefined,

        isRate: def.aggregate === 'mean',

        nonNegative: metric === 'requests' || metric === 'tokens',
      }),
    [displayedSeriesRows, metricColumn, displayedRange, def.aggregate, columns.requests, metric]
  );

  const chartTimestamps = useMemo(() => series.points.map((p) => p.t), [series]);

  const chartValues = useMemo(() => plottableValues(series), [series]);

  const seriesSummary = useMemo(() => summarizeRows(displayedSeriesRows), [displayedSeriesRows]);

  const completionReportedOnScreen = displayedSeriesRows.some(
    (row) => (readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens')) !== null
  );

  const trimmedWeight = series.trimmedWeight;

  const modelItems = useMemo(
    () =>
      buildRanked(displayedModelRows, {
        dimension: DIMENSIONS.model,
        valueColumn: columns.spend,
        collapseRest: false,
        tieBreak: 'tokens',
      }),
    [displayedModelRows, columns.spend]
  );

  const modelBars = useMemo(() => collapseRanked(modelItems, BAR_LIMIT), [modelItems]);

  const modelPositiveTotal = useMemo(
    () => modelItems.reduce((sum, item) => sum + (item.value > 0 ? item.value : 0), 0),
    [modelItems]
  );

  const providerBars = useMemo(
    () =>
      buildRanked(displayedProviderRows, {
        dimension: DIMENSIONS.provider,
        valueColumn: columns.spend,
        limit: BAR_LIMIT,
        collapseRest: true,
        tieBreak: 'tokens',
      }),
    [displayedProviderRows, columns.spend]
  );

  const keyBars = useMemo(
    () =>
      buildRanked(displayedKeyRows, {
        dimension: DIMENSIONS.apiKey,
        valueColumn: columns.spend,
        limit: BAR_LIMIT,
        collapseRest: true,
        tieBreak: 'requests',
      }),
    [displayedKeyRows, columns.spend]
  );

  const modelSpendReported = rowsReportSpend(displayedModelRows, columns.spend);
  const providerSpendReported = rowsReportSpend(displayedProviderRows, columns.spend);
  const keySpendReported = rowsReportSpend(displayedKeyRows, columns.spend);

  const modelDisplay = useMemo(
    () => revalueZeroSpend(modelBars, 'tokens', modelSpendReported),
    [modelBars, modelSpendReported]
  );
  const providerDisplay = useMemo(
    () => revalueZeroSpend(providerBars, 'tokens', providerSpendReported),
    [providerBars, providerSpendReported]
  );

  const keyDisplay = useMemo(
    () => revalueZeroSpend(keyBars, 'requestCount', keySpendReported),
    [keyBars, keySpendReported]
  );

  const rankingSums = (bars: readonly RankedItem[]) => ({
    tokens: bars.reduce((sum, item) => sum + (item.tokens > 0 ? item.tokens : 0), 0),
    requests: bars.reduce((sum, item) => sum + (item.requestCount > 0 ? item.requestCount : 0), 0),
  });
  const modelSums = rankingSums(modelBars);
  const providerSums = rankingSums(providerBars);
  const keySums = rankingSums(keyBars);
  const unreportedCaption = (
    spendReported: boolean,
    bars: readonly RankedItem[],
    sums: { tokens: number; requests: number },
    primary: 'tokens' | 'requests'
  ): string | null => {
    if (spendReported || bars.length === 0) return null;
    if (primary === 'tokens' && sums.tokens > 0) return 'Spend not reported — ranked by tokens';
    if (sums.requests > 0) return 'Spend not reported — ranked by requests';
    return 'Spend not reported';
  };
  const modelUnreportedCaption = unreportedCaption(
    modelSpendReported,
    modelBars,
    modelSums,
    'tokens'
  );
  const providerUnreportedCaption = unreportedCaption(
    providerSpendReported,
    providerBars,
    providerSums,
    'tokens'
  );
  const keyUnreportedCaption = unreportedCaption(keySpendReported, keyBars, keySums, 'requests');

  const modelRankedBy =
    modelDisplay.metric ??
    (modelSpendReported ? 'spend' : modelSums.tokens > 0 ? 'tokens' : 'requests');
  const providerRankedBy =
    providerDisplay.metric ??
    (providerSpendReported ? 'spend' : providerSums.tokens > 0 ? 'tokens' : 'requests');
  const keyRankedBy = keyDisplay.metric ?? (keySpendReported ? 'spend' : 'requests');

  const modelBarsBodyHidden =
    columns.spend.length > 0 &&
    !modelShowFrozen &&
    !modelHeldForHeroWindow &&
    ((modelQuery.isPending &&
      isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online)) ||
      (!modelQuery.isPending && modelQuery.data === undefined));

  const modelSectionTitle = 'Spend by model';
  const providerSectionTitle = 'Spend by provider';
  const keySectionTitle = 'Spend by API key';
  const donutSectionTitle = 'Cost share by model';

  const modelAllZero =
    modelSpendReported && modelBars.length > 0 && modelBars.every((i) => i.value === 0);
  const providerAllZero =
    providerSpendReported && providerBars.length > 0 && providerBars.every((i) => i.value === 0);
  const keyAllZero = keySpendReported && keyBars.length > 0 && keyBars.every((i) => i.value === 0);
  const modelHasNegatives = modelItems.some((i) => i.value < 0);

  // Newest failed read whose data is still on screen, including frozen pairs.
  const staleFailure = useMemo(() => {
    const failed = [seriesQuery, modelQuery, providerQuery, keyQuery]
      .filter(
        (query) =>
          query.error !== null &&
          (query.data !== undefined ||
            (query === seriesQuery && displayedFrozenSeries !== null) ||
            (query === modelQuery && modelFrozenFailed) ||
            (query === providerQuery && providerFrozenFailed) ||
            (query === keyQuery && keyFrozenFailed))
      )
      .sort((a, b) => (b.errorUpdatedAt ?? 0) - (a.errorUpdatedAt ?? 0))[0];
    return failed ?? null;
  }, [
    seriesQuery,
    modelQuery,
    providerQuery,
    keyQuery,
    displayedFrozenSeries,
    modelFrozenFailed,
    providerFrozenFailed,
    keyFrozenFailed,
  ]);
  const staleError = staleFailure?.error ? toApiError(staleFailure.error) : null;

  const freshness = useMemo(() => {
    const stamps = [
      seriesQuery.dataUpdatedAt,
      modelQuery.dataUpdatedAt,
      providerQuery.dataUpdatedAt,
      keyQuery.dataUpdatedAt,

      displayedFrozenSeries ? displayedFrozenSeries.updatedAt : 0,
      modelShowFrozen && frozenModel ? frozenModel.updatedAt : 0,
      providerShowFrozen && frozenProvider ? frozenProvider.updatedAt : 0,
      keyShowFrozen && frozenKey ? frozenKey.updatedAt : 0,
    ].filter((value) => typeof value === 'number' && value > 0);
    const latest = stamps.length > 0 ? Math.max(...stamps) : null;

    const failedStamp = staleFailure?.dataUpdatedAt ?? 0;
    if (staleError && failedStamp > 0) return failedStamp;

    if (staleError) {
      const frozenFailed = [
        [modelFrozenFailed, frozenModel, modelQuery.errorUpdatedAt],
        [providerFrozenFailed, frozenProvider, providerQuery.errorUpdatedAt],
        [keyFrozenFailed, frozenKey, keyQuery.errorUpdatedAt],
      ] as const;
      for (const [failed, frozen, errorUpdatedAt] of frozenFailed) {
        if (failed && frozen && staleFailure?.errorUpdatedAt === errorUpdatedAt) {
          return frozen.updatedAt;
        }
      }
    }

    if (displayedFrozenSeries) {
      return displayedFrozenSeries.updatedAt > 0 ? displayedFrozenSeries.updatedAt : latest;
    }
    return latest;
  }, [
    seriesQuery.dataUpdatedAt,
    modelQuery.dataUpdatedAt,
    providerQuery.dataUpdatedAt,
    keyQuery.dataUpdatedAt,
    displayedFrozenSeries,
    modelShowFrozen,
    frozenModel,
    providerShowFrozen,
    frozenProvider,
    keyShowFrozen,
    frozenKey,
    staleError,
    staleFailure,
    modelFrozenFailed,
    providerFrozenFailed,
    keyFrozenFailed,
    modelQuery.errorUpdatedAt,
    providerQuery.errorUpdatedAt,
    keyQuery.errorUpdatedAt,
  ]);

  const frozenSwitchFailed = displayedFrozenSeries !== null && seriesFailedNoData;

  const frozenFailure = (
    query: {
      error: unknown;
      isFetching: boolean;
      fetchStatus: string;
      refetch: () => unknown;
    },
    retryAccessibilityLabel: string
  ) => (
    <PartialNotice
      failedCount={1}
      phrase={`Couldn't load ${timeRange.label} — showing the previous window`}
      retryAccessibilityLabel={retryAccessibilityLabel}
      onRetry={() => {
        if (!retryAfterWaiting(query.error)) void query.refetch();
      }}
      busy={query.isFetching}
      paused={query.fetchStatus === 'paused'}
      disabledUntil={toApiError(query.error).retryAfterUntil}
      alert={false}
    />
  );
  const frozenFailureNotice = frozenSwitchFailed
    ? frozenFailure(seriesQuery, 'Retry loading the requested window')
    : null;
  const modelFailureNotice =
    modelFrozenFailed && !frozenSwitchFailed
      ? frozenFailure(modelQuery, 'Retry loading the model breakdown for the requested window')
      : null;
  const providerFailureNotice =
    providerFrozenFailed && !frozenSwitchFailed
      ? frozenFailure(
          providerQuery,
          'Retry loading the provider breakdown for the requested window'
        )
      : null;
  const keyFailureNotice =
    keyFrozenFailed && !frozenSwitchFailed
      ? frozenFailure(keyQuery, 'Retry loading the per-key breakdown for the requested window')
      : null;

  const truncatedSections = useMemo(() => {
    const sections: string[] = [];
    const seriesTruncated = displayedFrozenSeries
      ? displayedFrozenSeries.truncated
      : (seriesQuery.data?.truncated ?? false);
    if (seriesTruncated) sections.push('the trend');
    if (displayedModelTruncated) sections.push('the model breakdown');
    if (displayedProviderTruncated) sections.push('the provider breakdown');
    if (displayedKeyTruncated) sections.push('the per-key breakdown');
    return sections;
  }, [
    displayedFrozenSeries,
    displayedModelTruncated,
    displayedProviderTruncated,
    displayedKeyTruncated,
    seriesQuery.data,
  ]);

  const sectionQueries = [seriesQuery, modelQuery, providerQuery, keyQuery];
  const erroredSections = sectionQueries.filter(
    (query) => query.error !== null && query.data === undefined
  );
  const anySectionData = sectionQueries.some((query) => query.data !== undefined);
  const totalFailureError =
    !displayedFrozenSeries &&
    !anySectionData &&
    erroredSections.length >= 3 &&
    erroredSections[0]?.error
      ? toApiError(erroredSections[0].error)
      : null;

  const offlinePending =
    !anySectionData &&
    sectionQueries.every((query) => query.isPending && (query.fetchStatus === 'paused' || !online));

  const latencyMean = series.weightedMean;
  const headlineValue = def.aggregate === 'mean' ? latencyMean : series.windowTotal;

  const latencyUnavailable =
    metric === 'latency' &&
    !displayedWithin31Days &&
    !(within31Days && (seriesQuery.isPlaceholderData || showingFrozenAfterFailure));

  // A rate with no weights is unavailable (—), never a fabricated value.
  const metricUnavailable =
    metricColumn.length === 0 || !series.hasValue || latencyUnavailable || headlineValue === null;
  const headline = metricUnavailable ? '—' : def.format(headlineValue);

  const baseExplain =
    metric === 'spend' && metricColumn === 'total_usage'
      ? 'OpenRouter credits plus estimated BYOK provider cost where used, across every model and provider in this range, in USD.'
      : def.explain;

  const seriesDataReceived = seriesQuery.data !== undefined || displayedFrozenSeries !== null;
  const seriesFailedFirstLoad =
    seriesQuery.error !== null && seriesQuery.data === undefined && displayedFrozenSeries === null;
  const seriesFirstLoadOffline = isOfflinePending(
    seriesQuery.isPending,
    seriesQuery.fetchStatus,
    online
  );
  const headlineExplain = metricUnavailable
    ? latencyUnavailable
      ? 'OpenRouter only reports latency for windows of 31 days or less, so it is not fetched over 90 days.'
      : metricColumn.length === 0
        ? 'This account does not report this metric.'
        : seriesFailedFirstLoad
          ? 'Could not load this metric yet.'
          : seriesFirstLoadOffline && !seriesDataReceived
            ? 'You are offline, so this metric has not loaded yet.'
            : !series.hasValue && seriesDataReceived
              ? `This account reported no ${def.label.toLowerCase()} in this range.`
              : trimmedWeight > 0 && series.trimmedPartialBucket
                ? 'Request counts were reported only in the current partial period, so a weighted average cannot be computed from completed periods.'
                : 'No request counts reported, so a weighted average cannot be computed.'
    : baseExplain;
  const hasData = series.hasNonZero;

  const trimmedOnlyActive =
    !hasData &&
    series.trimmedPartialBucket &&
    (series.trimmedBucketValue !== 0 || (def.aggregate === 'mean' && trimmedWeight > 0));

  const netZeroSpend = metric === 'spend' && seriesSummary.hasActivity && seriesSummary.spendIsZero;

  const seriesPendingFirstLoad = seriesQuery.isPending && !displayedFrozenSeries;

  const seriesFirstLoadOfflinePending = seriesPendingFirstLoad && seriesFirstLoadOffline;

  const chartReady =
    (seriesQuery.data !== undefined || showingFrozenAfterFailure) &&
    metricColumn.length > 0 &&
    series.hasValue &&
    hasData;

  const switching = seriesQuery.isPlaceholderData;
  const previousWindow = switching || showingFrozenAfterFailure;

  const chartSectionRef = useRef<React.ElementRef<typeof Text>>(null);
  const remedyFocusPendingRef = useRef(false);
  const rangeRemedyFocusPendingRef = useRef(false);

  const suppressGenericAnnounceRef = useRef(false);

  // Platform-split focus move: remedy buttons unmount on press.
  const moveFocusToChartSection = useCallback(() => {
    const node = chartSectionRef.current ? findNodeHandle(chartSectionRef.current) : null;
    const target = node ?? chartSectionRef.current;
    if (Platform.OS === 'android') {
      try {
        if (chartSectionRef.current != null) {
          AccessibilityInfo.sendAccessibilityEvent(chartSectionRef.current as never, 'focus');
        }
      } catch {}
    } else if (Platform.OS === 'web') {
      try {
        (target as { focus?: () => void } | null)?.focus?.();
      } catch {}
    } else if (target != null) {
      AccessibilityInfo.setAccessibilityFocus(target as never);
    }
  }, []);
  const wasSwitchingRef = useRef(switching);
  const prevDisplayedLabelRef = useRef(displayedRange.label);

  const lastSettledRangeRef = useRef(range);
  useEffect(() => {
    if (!isFocused) return;
    const wasSwitching = wasSwitchingRef.current;
    wasSwitchingRef.current = switching;
    const labelChanged = prevDisplayedLabelRef.current !== displayedRange.label;
    prevDisplayedLabelRef.current = displayedRange.label;
    const rangeChanged = lastSettledRangeRef.current !== range;

    const suppress = suppressGenericAnnounceRef.current;
    if (suppress) suppressGenericAnnounceRef.current = false;
    if (!wasSwitching && switching) {
      if (!suppress && rangeChanged) {
        announce('Showing previous window while the new range loads');
      }
    } else if (labelChanged && !wasSwitching && !switching) {
      if (!suppress && rangeChanged && !seriesQuery.error)
        announce(`Now showing the ${displayedRange.label} trend`);
      if (rangeChanged && !seriesQuery.error) lastSettledRangeRef.current = range;
    } else if (wasSwitching && !switching) {
      if (seriesQuery.error) return;
      if (!suppress && rangeChanged) {
        announce(`Now showing the ${displayedRange.label} trend`);
      }
      if (rangeChanged) lastSettledRangeRef.current = range;
    }
  }, [isFocused, switching, displayedRange.label, seriesQuery.error, range]);

  const lastAnnouncedMetricRef = useRef<MetricKey | null>(null);
  useEffect(() => {
    if (!isFocused) return;
    if (lastAnnouncedMetricRef.current === null) {
      lastAnnouncedMetricRef.current = metric;
      return;
    }
    if (lastAnnouncedMetricRef.current === metric) return;
    lastAnnouncedMetricRef.current = metric;
    if (suppressGenericAnnounceRef.current) {
      suppressGenericAnnounceRef.current = false;
      return;
    }

    announce(
      metricUnavailable
        ? `${def.label}: ${headline}, ${headlineExplain}`
        : `${def.label}: ${headline}`
    );
  }, [metric, isFocused]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!remedyFocusPendingRef.current || metric !== 'requests') return;
    remedyFocusPendingRef.current = false;
    moveFocusToChartSection();
    announce('Now showing requests');
  }, [metric, moveFocusToChartSection]);
  useEffect(() => {
    if (!rangeRemedyFocusPendingRef.current) return;
    rangeRemedyFocusPendingRef.current = false;
    moveFocusToChartSection();

    announce(`Showing ${timeRange.label.charAt(0).toLowerCase()}${timeRange.label.slice(1)}`);
  }, [range, timeRange.label, moveFocusToChartSection]);
  const unit = bucketWord(displayedRange.granularity);

  // Memoised: one derivation feeds the caption, its label and the visible text.
  const chartCaption = useMemo(() => {
    const { point: peakPointValue, tieCount } = peakInfo(series, def.format);
    const peakDateLabel = peakPointValue
      ? formatBucketReadout(new Date(peakPointValue.t), displayedRange.granularity)
      : '';
    return {
      shape: describeShape(series),
      trend: trendDirection(series),
      peak: peakPointValue,
      tieCount,
      peakDateLabel,
    };
  }, [series, def.format, displayedRange.granularity]);
  const peak = chartCaption.peak;
  const peakTies = chartCaption.tieCount;
  const peakDateLabel = chartCaption.peakDateLabel;

  const showFreeSpend = metric === 'spend' && seriesSummary.spendFree && !metricUnavailable;

  const widerIndex = RANGE_ORDER.indexOf(range);
  const nextWiderRange: RangeKey | undefined =
    widerIndex >= 0 && widerIndex < RANGE_ORDER.length - 1
      ? RANGE_ORDER[widerIndex + 1]
      : undefined;

  const chartA11y = useMemo(() => {
    if (latencyUnavailable) return 'Latency is not available over 90 days';

    if (metricColumn.length === 0) return 'This account does not report this metric';

    if (seriesFailedFirstLoad) return 'Could not load this metric yet';
    if (seriesFirstLoadOffline && !seriesDataReceived)
      return 'You are offline, so this metric has not loaded yet';
    if (!series.hasValue && seriesDataReceived)
      return `This account reported no ${def.label.toLowerCase()} in this range`;
    if (trimmedOnlyActive) {
      if (def.aggregate === 'mean' && trimmedWeight > 0) {
        return `Request counts were reported only in the current partial ${unit}, so no weighted ${def.label.toLowerCase()} can be computed from completed ${plural(unit, 2)} yet`;
      }
      return `${def.format(series.trimmedBucketValue)} in the current partial ${unit} to date; completed ${plural(unit, 2)} show no ${def.label.toLowerCase()} in this window`;
    }
    if (series.points.length === 0)
      return `No ${def.label.toLowerCase()} data in the ${displayedRange.label.toLowerCase()}`;
    if (!hasData)
      return `No ${def.label.toLowerCase()} recorded in the ${displayedRange.label.toLowerCase()}`;
    const aggregate = def.aggregate === 'mean' ? 'mean' : 'total';

    const partialWord = unit === 'week' ? 'week' : unit === 'hour' ? 'hour' : 'partial period';
    const includesCurrent = series.trimmedPartialBucket && series.trimmedBucketValue !== 0;
    return [
      `${def.label} over the ${displayedRange.label.toLowerCase()}`,
      `${aggregate} ${headline}${includesCurrent ? ` including the current ${partialWord} to date` : ''}`,
      `peak ${def.format(peak?.v ?? series.peak)}`,
      chartCaption.shape,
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
    chartCaption,
    trimmedOnlyActive,
    trimmedWeight,
    seriesFailedFirstLoad,
    seriesFirstLoadOffline,
    seriesDataReceived,
  ]);

  const openModelLockRef = useRef(0);
  const openModelByKey = useCallback(
    (key: string) => {
      if (key === '__other__' || key === '__rest__' || !key.includes('/') || !isSafeIdentifier(key))
        return;
      const now = Date.now();
      if (now - openModelLockRef.current < 600) return;
      openModelLockRef.current = now;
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

  const modelMetric = modelDisplay.metric;
  const modelFormatValue = useCallback(
    (v: number) => formatRankedValue(modelMetric, v),
    [modelMetric]
  );
  const modelFormatDetail = useCallback(
    (item: RankedItem) => formatRankedDetail(modelMetric, item),
    [modelMetric]
  );

  const modelLeading = useCallback(
    (item: RankedItem) => {
      if (item.key === '__other__' || !item.key.includes('/')) {
        return <View style={styles.logoSpacer} />;
      }
      const vendor = item.key.split('/')[0];
      return vendor && vendor.length > 0 ? (
        <VendorLogo
          vendor={vendor}
          kind="author"
          size={MODEL_LOGO_SIZE}
          icons={providerIcons}
          retryKey={providerIconsUpdatedAt}
          transitionMs={0}
        />
      ) : (
        <View style={styles.logoSpacer} />
      );
    },
    [providerIcons, providerIconsUpdatedAt]
  );
  const providerMetric = providerDisplay.metric;
  const providerFormatValue = useCallback(
    (v: number) => formatRankedValue(providerMetric, v),
    [providerMetric]
  );
  const providerFormatDetail = useCallback(
    (item: RankedItem) => formatRankedDetail(providerMetric, item),
    [providerMetric]
  );
  const keyMetric = keyDisplay.metric;
  const keyFormatValue = useCallback((v: number) => formatRankedValue(keyMetric, v), [keyMetric]);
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

  if (!connected && !credentialHydrated) {
    return (
      <Screen testID="usage-screen">
        <ScreenTitle title="Usage" />
        <SkeletonList rows={4} accessibilityLabel="Loading usage" />
      </Screen>
    );
  }
  if (!connected && credentialStatus === 'checking') {
    if (credentialError) {
      return (
        <CredentialCheckingGate
          error={credentialError}
          retrying={credentialRetrying}
          onRetry={() => void retryCredential()}
        />
      );
    }
    return (
      <Screen testID="usage-screen">
        <ScreenTitle title="Usage" />
        <SkeletonList rows={4} accessibilityLabel="Loading usage" />
      </Screen>
    );
  }
  if (!connected) {
    const clipboardClearFailed = credentialError?.message === CLIPBOARD_CLEAR_ERROR_MESSAGE;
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
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="callout" tone="secondary">
                {credentialStatus === 'invalid'
                  ? 'OpenRouter did not accept the stored key. Connect a different Management key to see usage.'
                  : 'Connect a Management key to see spend, requests and tokens.'}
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
          primaryAction={<Button label="Connect a key" block onPress={pushConnectManagement} />}
          secondaryAction={
            clipboardClearFailed ? (
              <Button
                label="Try clearing the clipboard again"
                variant="secondary"
                block
                loading={clipboardRetrying}
                onPress={() => {
                  setClipboardRetrying(true);
                  void retryClipboardClear()
                    .then((cleared) =>
                      announce(cleared ? CLIPBOARD_CLEARED_MESSAGE : CLIPBOARD_CLEAR_ERROR_MESSAGE)
                    )
                    .finally(() => setClipboardRetrying(false));
                }}
              />
            ) : undefined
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
    <Screen
      testID="usage-screen"
      onRefresh={refresh}
      refreshing={screenRefreshing}
      refreshTitle={freshness === null ? undefined : formatLastUpdated(freshness)}
    >
      <View style={{ gap: theme.spacing.md }}>
        <ScreenTitle title="Usage" />
        <Segmented
          options={RANGE_SEGMENTS}
          value={range}
          onChange={setRange}
          accessibilityLabel="Time range"
        />
        <FreshnessNote
          timestamp={freshness}
          suffix={` · ${displayedRange.label}`}
          error={staleError}
        />
      </View>

      {truncatedSections.length > 0 ? (
        <Notice
          tone="warning"
          level="sunken"
          alert
          title="Results were capped"
          body={`OpenRouter returned a partial result set for ${truncatedSections.join(', ')}. Totals derived from ${truncatedSections.join(', ')} exclude whatever was cut off, so they understate real usage.${displayedRange.key === '24h' ? '' : ' Shorten the range or split it to get a complete answer.'}`}
        />
      ) : null}

      {offlinePending ? (
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={refresh}
          busy={refreshing}
          paused={seriesQuery.fetchStatus === 'paused'}
        />
      ) : totalFailureError ? (
        <ErrorState
          error={totalFailureError}
          onRetry={refresh}
          busy={refreshing}
          paused={seriesQuery.fetchStatus === 'paused'}
        />
      ) : (
        <>
          <View style={{ gap: theme.spacing.xs }}>
            <Text
              variant="overline"
              tone="tertiary"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              {...(Platform.OS === 'web'
                ? ({ 'aria-hidden': true } as Record<string, unknown>)
                : null)}
            >
              {previousWindow ? `${def.label} · previous window` : def.label}
            </Text>
            {showFreeSpend ? (
              <>
                <Text
                  variant="captionStrong"
                  tone="secondary"
                  accessibilityLabel={
                    previousWindow
                      ? 'All usage free in this window, showing previous window'
                      : undefined
                  }
                >
                  All usage free in this window
                </Text>
                <Text variant="caption" tone="secondary">
                  {headlineExplain}
                </Text>
                <View style={[styles.promotedRow, { gap: theme.spacing.lg }]}>
                  <Stat
                    label="Requests"
                    value={formatInteger(seriesSummary.requests)}
                    style={styles.promotedStat}
                  />
                  <Stat
                    label={seriesSummary.totalTokens !== null ? 'Tokens' : 'Tokens not reported'}
                    value={formatTokens(seriesSummary.totalTokens)}
                    style={styles.promotedStat}
                  />
                </View>
              </>
            ) : seriesPendingFirstLoad && !seriesFirstLoadOfflinePending ? (
              <SkeletonPulse accessibilityLabel={`Loading ${def.label.toLowerCase()}`}>
                <Skeleton width="55%" height={44} radius={theme.radius.sm} />
              </SkeletonPulse>
            ) : (
              <>
                <Text
                  variant="display"
                  accessibilityLabel={`${def.label}: ${headline}, ${headlineExplain}${previousWindow ? ', showing previous window' : ''}`}
                >
                  {headline}
                </Text>
                <Text
                  variant="caption"
                  tone="secondary"
                  accessibilityElementsHidden={true}
                  importantForAccessibility="no-hide-descendants"
                  {...(Platform.OS === 'web'
                    ? ({ 'aria-hidden': true } as Record<string, unknown>)
                    : null)}
                >
                  {headlineExplain}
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
              </>
            )}
          </View>

          <Segmented
            options={METRIC_OPTIONS}
            value={metric}
            onChange={setMetric}
            accessibilityLabel="Metric"
          />
          <View style={{ gap: theme.spacing.md }}>
            <SectionHeader
              title={`${def.label} over time`}
              scope={previousWindow ? 'Previous window' : undefined}
              titleRef={chartSectionRef}
            />
            {frozenFailureNotice}
            <Surface level="base" padding={theme.spacing.lg}>
              {latencyUnavailable ? (
                <EmptyState
                  compact
                  title="Not available over 90 days"
                  body="OpenRouter exposes latency only for windows of 31 days or less. Switch to 30D or 7D to see how long requests take."
                />
              ) : seriesQuery.isPending ? (
                isOfflinePending(seriesQuery.isPending, seriesQuery.fetchStatus, online) ? (
                  <OfflineState paused={seriesQuery.fetchStatus === 'paused'} />
                ) : (
                  <SkeletonChart
                    height={190}
                    accessibilityLabel={`Loading ${def.label.toLowerCase()} over time`}
                  />
                )
              ) : seriesQuery.data === undefined && !showingFrozenAfterFailure ? (
                seriesQuery.error ? (
                  <ErrorState
                    compact
                    announceOnMount
                    error={toApiError(seriesQuery.error)}
                    onRetry={
                      seriesQuery.fetchStatus === 'paused'
                        ? undefined
                        : () => void seriesQuery.refetch()
                    }
                    busy={seriesQuery.isFetching}
                    paused={seriesQuery.fetchStatus === 'paused'}
                  />
                ) : null
              ) : seriesQuery.isPlaceholderData && !series.hasValue && metricColumn.length > 0 ? (
                heroPausedOffline ? (
                  <OfflineState paused={seriesQuery.fetchStatus === 'paused'} />
                ) : (
                  <SkeletonChart
                    height={190}
                    accessibilityLabel={`Loading ${def.label.toLowerCase()} over time`}
                  />
                )
              ) : metricColumn.length === 0 || !series.hasValue ? (
                <EmptyState
                  compact
                  icon="usage"
                  title={`No ${def.label.toLowerCase()} data in this range`}
                  body={
                    metricColumn.length === 0
                      ? 'This account does not report this metric, so there is nothing to plot. The other metrics are unaffected.'
                      : `This account reported no ${def.label.toLowerCase()} in this range, or did not report it at all.`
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
                        suppressGenericAnnounceRef.current = true;
                        remedyFocusPendingRef.current = true;
                        setMetric('requests');
                      }}
                    />
                  }
                />
              ) : trimmedOnlyActive ? (
                <EmptyState
                  compact
                  icon="usage"
                  title={
                    def.aggregate === 'mean' && trimmedWeight > 0
                      ? `No completed-period ${def.label.toLowerCase()} yet`
                      : `Current ${unit} to date shows ${series.trimmedBucketValue < 0 ? 'a credit' : def.label.toLowerCase()}`
                  }
                  body={
                    def.aggregate === 'mean' && trimmedWeight > 0
                      ? `Request counts were reported only in the current partial ${unit}, so no weighted ${def.label.toLowerCase()} can be computed from completed ${plural(unit, 2)} yet.`
                      : `${def.format(series.trimmedBucketValue)} in the current partial ${unit} — completed ${plural(unit, 2)} show no ${def.label.toLowerCase()} in this window.`
                  }
                />
              ) : !hasData ? (
                <EmptyState
                  compact
                  icon="usage"

                  title={netZeroSpend ? 'No net spend in this window' : def.empty}
                  body={
                    netZeroSpend
                      ? 'Charges and refunds cancelled out in this window.'
                      : nextWiderRange
                        ? 'OpenRouter answered for this range and recorded nothing. That is a measurement, not a failed load — widen the range, or send a request through OpenRouter.'
                        : 'OpenRouter answered for this range and recorded nothing. That is a measurement, not a failed load — send a request through OpenRouter.'
                  }
                  action={
                    nextWiderRange ? (
                      <Button
                        label="View wider range"
                        variant="secondary"
                        size="sm"
                        onPress={() => {
                          suppressGenericAnnounceRef.current = true;
                          rangeRemedyFocusPendingRef.current = true;
                          setRange(nextWiderRange);
                        }}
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
                  formatTick={metric === 'latency' ? formatDurationAxis : undefined}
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
                  accessibilityLabel={`${chartCaption.shape}, ${trendWord(chartCaption.trend)}, peak ${def.format(peak?.v ?? series.peak)}${peak && peakTies === 1 ? ` ${displayedRange.granularity === 'week' ? 'in' : 'on'} ${peakDateLabel}` : ''}`}
                >
                  {[
                    chartCaption.shape,
                    trendWord(chartCaption.trend),
                    peak
                      ? `peak ${def.format(peak.v ?? series.peak)}${peakTies === 1 ? ` ${displayedRange.granularity === 'week' ? 'in' : 'on'} ${peakDateLabel}` : ''}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              ) : null}
            </Surface>
          </View>

          {range === '90d' && isWeeklyRange ? (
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
                {...sectionScope(
                  modelShowFrozen,
                  modelQuery.isPlaceholderData,
                  modelShowRequestedScope,
                  timeRange
                )}
              />
              {modelFailureNotice}
              {columns.spend.length === 0 ? (
                <NoSpendSplit />
              ) : modelQuery.isPending && !modelShowFrozen ? (
                isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online) ? (
                  <OfflineState paused={modelQuery.fetchStatus === 'paused'} />
                ) : (
                  <DonutSkeleton />
                )
              ) : modelQuery.data === undefined && !modelShowFrozen ? (
                modelQuery.error ? (
                  <ErrorState
                    compact
                    announceOnMount
                    error={toApiError(modelQuery.error)}
                    onRetry={modelQuery.fetchStatus === 'paused' ? undefined : refresh}
                    busy={modelQuery.isFetching}
                    paused={modelQuery.fetchStatus === 'paused'}
                  />
                ) : null
              ) : modelHeldForHeroWindow ? (
                <DonutSkeleton />
              ) : modelItems.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="No model spend was recorded in this range, so there is nothing to split by model."
                />
              ) : modelPositiveTotal <= 0 ? (
                !modelSpendReported ? (
                  <EmptyState
                    compact
                    icon="usage"
                    title="Spend not reported"
                    body="No spend figure to split by model — OpenRouter did not report spend in this range."
                  />
                ) : modelItems.every((i) => i.value === 0) ? (
                  <EmptyState
                    compact
                    icon="usage"
                    title="All usage free in this window"
                    body="No spend to split by model."
                  />
                ) : (
                  <EmptyState
                    compact
                    icon="usage"
                    title="No positive spend to split by model"
                    body="Negative values are excluded from the ring."
                  />
                )
              ) : (
                <DonutChartBox
                  items={modelItems}
                  colors={theme.series}
                  centerLabel={displayedModelTruncated ? 'partial total' : 'total'}
                  onPressItem={openModelByKey}
                  isItemPressable={isPressableModelItem}
                />
              )}
              {modelHasNegatives && modelPositiveTotal > 0 ? (
                <Text variant="caption" tone="tertiary">
                  Negative values are excluded from the ring and centre total.
                </Text>
              ) : null}
              {displayedModelTruncated ? <ModelTruncationNote /> : null}
            </View>
          </Section>
          {modelBarsBodyHidden ? null : (
            <Section>
              <View style={{ gap: theme.spacing.md }}>
                <SectionHeader
                  title={modelSectionTitle}
                  {...sectionScope(
                    modelShowFrozen,
                    modelQuery.isPlaceholderData,
                    modelShowRequestedScope,
                    timeRange
                  )}
                />
                {modelAllZero ? (
                  <Text variant="caption" tone="tertiary">
                    {`All $0 · ranked by ${modelDisplay.metric ?? 'tokens'}`}
                  </Text>
                ) : modelUnreportedCaption ? (
                  <Text variant="caption" tone="tertiary">
                    {modelUnreportedCaption}
                  </Text>
                ) : null}
                {columns.spend.length === 0 ? (
                  <NoSpendSplit />
                ) : modelQuery.isPending && !modelShowFrozen ? (
                  isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online) ? null : (
                    <SkeletonBars rows={4} accessibilityLabel="Loading top models" />
                  )
                ) : modelQuery.data === undefined &&
                  !modelShowFrozen ? null : modelHeldForHeroWindow ? (
                  <SkeletonBars rows={4} accessibilityLabel="Loading top models" />
                ) : modelBars.length === 0 ? (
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
                    rankedBy={modelRankedBy}
                    formatValue={modelFormatValue}
                    formatDetail={modelFormatDetail}
                    leading={modelLeading}
                    onPressItem={openModel}
                    isItemPressable={isPressableModelItem}
                  />
                )}
              </View>
            </Section>
          )}

          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title={providerSectionTitle}
                {...sectionScope(
                  providerShowFrozen,
                  providerQuery.isPlaceholderData,
                  providerShowRequestedScope,
                  timeRange
                )}
              />
              {providerFailureNotice}
              {providerAllZero ? (
                <Text variant="caption" tone="tertiary">
                  {`All $0 · ranked by ${providerDisplay.metric ?? 'tokens'}`}
                </Text>
              ) : providerUnreportedCaption ? (
                <Text variant="caption" tone="tertiary">
                  {providerUnreportedCaption}
                </Text>
              ) : null}
              {displayedWithin31Days || (within31Days && previousWindow) ? (
                columns.spend.length === 0 ? (
                  <NoSpendSplit />
                ) : providerQuery.isPending && !providerShowFrozen ? (
                  isOfflinePending(providerQuery.isPending, providerQuery.fetchStatus, online) ? (
                    <OfflineState paused={providerQuery.fetchStatus === 'paused'} />
                  ) : (
                    <SkeletonBars rows={4} accessibilityLabel="Loading providers" />
                  )
                ) : providerQuery.data === undefined && !providerShowFrozen ? (
                  providerQuery.error ? (
                    <ErrorState
                      compact
                      announceOnMount
                      error={toApiError(providerQuery.error)}
                      onRetry={providerQuery.fetchStatus === 'paused' ? undefined : refresh}
                      busy={providerQuery.isFetching}
                      paused={providerQuery.fetchStatus === 'paused'}
                    />
                  ) : null
                ) : providerHeldForHeroWindow ? (
                  <SkeletonBars rows={4} accessibilityLabel="Loading providers" />
                ) : providerBars.length === 0 ? (
                  <EmptyState
                    compact
                    title="No provider split"
                    body="No provider recorded spend in this range."
                  />
                ) : (
                  <RankedBars
                    items={providerDisplay.items}
                    maxRows={BAR_LIMIT + 1}
                    accessibilityLabel={providerSectionTitle}
                    rankedBy={providerRankedBy}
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
                {...sectionScope(
                  keyShowFrozen,
                  keyQuery.isPlaceholderData,
                  keyShowRequestedScope,
                  timeRange
                )}
              />
              {keyFailureNotice}
              {keyAllZero ? (
                <Text variant="caption" tone="tertiary">
                  All $0 · ranked by requests
                </Text>
              ) : keyUnreportedCaption ? (
                <Text variant="caption" tone="tertiary">
                  {keyUnreportedCaption}
                </Text>
              ) : null}
              {columns.spend.length === 0 ? (
                <NoSpendSplit />
              ) : keyQuery.isPending && !keyShowFrozen ? (
                isOfflinePending(keyQuery.isPending, keyQuery.fetchStatus, online) ? (
                  <OfflineState paused={keyQuery.fetchStatus === 'paused'} />
                ) : (
                  <SkeletonBars rows={4} accessibilityLabel="Loading top keys" />
                )
              ) : keyQuery.data === undefined && !keyShowFrozen ? (
                keyQuery.error ? (
                  <ErrorState
                    compact
                    announceOnMount
                    error={toApiError(keyQuery.error)}
                    onRetry={keyQuery.fetchStatus === 'paused' ? undefined : refresh}
                    busy={keyQuery.isFetching}
                    paused={keyQuery.fetchStatus === 'paused'}
                  />
                ) : null
              ) : keyHeldForHeroWindow ? (
                <SkeletonBars rows={4} accessibilityLabel="Loading top keys" />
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
                    rankedBy={keyRankedBy}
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
          {(seriesQuery.data !== undefined || showingFrozenAfterFailure) &&
          !seriesSummary.isEmpty ? (
            <InsightCard
              summary={seriesSummary}
              busy={previousWindow}
              completionReported={completionReportedOnScreen}
            />
          ) : null}
        </>
      )}
    </Screen>
  );
}

interface Insight {
  label: string;
  value: string;
  reading: string;
}

function donutSizeForWidth(width: number): number {
  return Math.min(248, Math.max(168, Math.round(width * 0.4)));
}

function useMeasuredWidth(): [number, (e: { nativeEvent: { layout: { width: number } } }) => void] {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback(
    (e: { nativeEvent: { layout: { width: number } } }) => {
      const next = e.nativeEvent.layout.width;
      if (next > 0 && next !== width) setWidth(next);
    },
    [width]
  );
  return [width, onLayout];
}

// Leaf owns measured width so resizes do not re-render the screen.
function DonutChartBox({
  items,
  colors,
  centerLabel,
  onPressItem,
  isItemPressable,
}: {
  items: readonly RankedItem[];
  colors: readonly string[];
  centerLabel: string;
  onPressItem: (key: string) => void;
  isItemPressable?: (item: RankedItem) => boolean;
}) {
  const [boxWidth, onLayout] = useMeasuredWidth();
  return (
    <View style={styles.donut} testID="usage-donut-box" onLayout={onLayout}>
      <View style={styles.donutBox}>
        <DonutChart
          items={items}
          colors={colors}
          size={donutSizeForWidth(boxWidth)}
          maxSlices={6}
          centerLabel={centerLabel}
          formatValue={formatMoney}
          legend
          onPressItem={onPressItem}
          isItemPressable={isItemPressable}
          accessibilityHint="Opens the model detail page"
        />
      </View>
    </View>
  );
}

function DonutSkeleton() {
  const theme = useTheme();
  const [boxWidth, onLayout] = useMeasuredWidth();
  const size = donutSizeForWidth(boxWidth);
  return (
    <View style={styles.donutSkeleton} testID="usage-donut-skeleton-box" onLayout={onLayout}>
      <SkeletonPulse
        style={{ gap: theme.spacing.lg, alignItems: 'center' }}
        accessibilityLabel="Loading spend split"
      >
        <Skeleton width={size} height={size} radius={theme.radius.lg} />
        <View style={{ width: '100%', maxWidth: 480, gap: 6 }}>
          {[260, 240, 260, 220, 260, 200].map((w, i) => (
            <Skeleton key={i} width={w} height={44} />
          ))}
        </View>
      </SkeletonPulse>
    </View>
  );
}

// Per-request ratios, each with a reading of what the number means.
function InsightCard({
  summary,
  busy = false,
  completionReported,
}: {
  summary: ReturnType<typeof summarizeRows>;
  busy?: boolean;

  completionReported: boolean;
}) {
  const theme = useTheme();

  const insights: Insight[] = [
    {
      label: 'Cost per request',
      value: formatMoney(summary.costPerRequest),

      reading: !summary.hasSpend
        ? 'Spend was not reported for this range.'
        : summary.costPerRequest === null
          ? summary.requestsReported
            ? 'No requests in this range, so there is no average to divide.'
            : 'No request count was reported for this range, so there is no average to divide.'
          : summary.costPerRequest < 0
            ? 'Net credit in this window — refunds outweigh charges.'
            : summary.spendFree
              ? 'Free in this window.'
              : summary.costPerRequest === 0
                ? 'No net spend in this window.'
                : summary.costPerRequest < 0.005
                  ? 'Each request costs a fraction of a cent. Token volume, not call count, is what the bill is made of.'
                  : 'This is what one request costs on average across every model in the range.',
    },
    {
      label: 'Tokens per request',
      value: summary.tokensPerRequest === null ? '—' : formatTokens(summary.tokensPerRequest),

      reading:
        summary.totalTokens === null
          ? 'Tokens were not reported for this range.'
          : summary.tokensPerRequest === null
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
          ? !completionReported
            ? 'Completion tokens were not reported for this range.'
            : summary.completionTokens === 0
              ? 'No completion tokens, so there is no reasoning to divide out.'
              : 'Reasoning tokens were not reported for this range.'
          : summary.reasoningShare > 0.5
            ? 'Most completion tokens were spent thinking. Reasoning tokens are already inside the completion count, so this is not extra spend added on top.'
            : 'Share of completion tokens spent thinking before answering. Reasoning tokens are already counted inside completion tokens, so this is a slice, not an addition.',
    },
  ];

  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <SectionHeader title="Per-request shape" scope={busy ? 'Previous window' : undefined} />
      {insights.map((insight, index) => (
        <View key={insight.label} style={{ marginTop: index === 0 ? 0 : theme.spacing.md }}>
          <View style={styles.insightHeader}>
            <Text
              variant="caption"
              tone="secondary"
              numberOfLines={2}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {insight.label}
            </Text>
            <Text variant="title3" tabular style={{ flexShrink: 0 }}>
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
  // Wraps at large Dynamic Type; 47% + 47% + 16 (lg gap) fits a phone column.
  promotedRow: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 8 },
  promotedStat: { flexBasis: '47%', flexGrow: 1, minWidth: 0 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 12 },
  noteText: { flex: 1 },

  logoSpacer: { width: MODEL_LOGO_SIZE, height: MODEL_LOGO_SIZE },
  donut: { alignItems: 'center', paddingVertical: 4 },
  donutBox: { width: '100%', maxWidth: 480, alignItems: 'center' },
  donutSkeleton: { alignItems: 'center' },
  insightHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
});
