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

const RANGE_SEGMENTS = RANGE_OPTIONS.map((r) => ({
  value: r.key,
  label: r.shortLabel,
  spokenLabel: `${r.shortLabel} — ${r.label}`,
}));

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

/**
 * True while the server-named `Retry-After` wait on this error is still
 * running. Pull-to-refresh must honour it exactly as the ErrorState
 * "Try again" button does: re-firing inside the named window earns a fresh
 * 429 carrying a brand-new full deadline, so an eagerly pulled refresh
 * becomes an extendable lockout loop spending the rate limit the wait
 * exists to protect. Mirrors Overview's helper of the same name.
 */
function retryAfterWaiting(error: unknown): boolean {
  if (!error) return false;
  return retryAfterRemainingMs(toApiError(error)) > 0;
}

/*
 * Per-key label masking is *not* done here any more: `buildRanked` masks
 * the apiKey dimension centrally and unconditionally (`lib/analytics/
 * series.ts` — every invisible/separator shape in its strip set, 64-hex
 * hashes masked to their last four whatever the key is, a cleaned label
 * equal to the cleaned key masked plainly). The local duplicate this
 * screen used to keep in step with that set is deleted rather than
 * extended: two masks drifting apart is how a decorated hash reaches the
 * visible label under a caption promising raw ids are masked, and the
 * caption below the per-key bars now promises only what the central mask
 * does.
 */

/**
 * The secondary line under a ranked row's value. The share exists only
 * against a positive grand total — at exactly $0 every row is ranked by the
 * secondary metric instead, and a printed "0%" twelve times over is the
 * wall this screen used to show (visual#2/#18). `RankedBars` strips a bare
 * percent segment in the same case; omitting it here keeps the caller's
 * intent — and the accessibility summary built from it — honest too.
 */
/**
 * Whether any adapted row actually reported spend. `buildRanked` folds an
 * absent spend column to 0 (`readNumberOrZero`), which makes "not reported"
 * indistinguishable from a measured zero in the ranking values alone — so
 * reported-ness is read from the source rows, exactly as Overview's
 * `rankingSpendReported` and the chart's `series.hasValue` gate do. The
 * picked column is checked alongside every spend candidate because
 * `adaptRows` normalises `cost`/`usage` onto `total_usage` (and only that
 * way), so a row carrying any of the three names for the same money counts.
 */
function rowsReportSpend(rows: readonly AnalyticsRow[], spendColumn: string): boolean {
  const candidates = spendColumn
    ? [spendColumn, ...METRIC_DEFS.spend.candidates]
    : METRIC_DEFS.spend.candidates;
  return rows.some((row) => candidates.some((candidate) => readNumber(row, candidate) !== null));
}

/**
 * Zero-spend re-valuation for the bars only (never the donut/modelItems):
 * when spend has no share, the primary column becomes tokens (models /
 * providers) or requests (keys), falling back to requests when tokens are
 * also all zero. Returns the metric name for titles/formatters. Gated on
 * spend having been *reported* (`spendReported`): unreported spend folded
 * to $0.00 must never re-value as a measured zero ranking under a
 * "ranked by tokens" caption — the bars keep their (folded) spend figures
 * and no caption claims an order spend did not produce.
 */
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

/**
 * The wire contract for a breakdown's metric list: drop empty names (a
 * column `pick` resolved to `''` because meta advertised no candidate) and,
 * once meta has advertised the account's metrics, drop anything it does not
 * list — `byok_usage` included, exactly as `seriesMetrics` filters it. An
 * empty-string metric or an unadvertised column on the wire is a malformed
 * body the server may reject wholesale while the hero (which filters) works.
 * Before meta settles (`knownMetrics === null`) the documented candidates
 * pass through untouched, as the series set's fallback does.
 */
function sanitizeBreakdownMetrics(
  wanted: readonly string[],
  knownMetrics: ReadonlySet<string> | null
): string[] {
  const supported = knownMetrics
    ? wanted.filter((c) => c.length > 0 && knownMetrics.has(c))
    : wanted.filter((c) => c.length > 0);
  return [...new Set(supported)];
}

function rankedDetail(item: RankedItem, secondary: string | undefined): string | undefined {
  const parts = [item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined, secondary];
  const kept = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return kept.length > 0 ? kept.join(' · ') : undefined;
}

/**
 * The last settled `{rows, window}` pair for one breakdown query — the
 * `frozenSeries` pattern generalised, so the donut, the model/provider/key
 * bars and the hero all retain their previous window through a failed
 * switch (or a failed bucket roll) instead of collapsing to per-section
 * error states beside a hero that kept its rows. Freezing is gated by the
 * caller on settled, non-placeholder data *and* on the hero not itself
 * being on the previous window: while the hero is frozen/switching, a
 * breakdown that settles on the new window must not overwrite the pair —
 * its new rows are held (the caller keeps rendering the pair) until the
 * hero lands, so the screen never shows two windows at once unlabelled.
 * An epoch/tier change discards the pair, never rendering one credential's
 * rows under another (render-phase adjustment, like `frozenSeries`).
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
 * The checking gate's error branch, as a leaf: it is the only surface that
 * reads the store's volatile `isRevalidating` slice, so subscribing here
 * (instead of at the screen root) keeps every foreground probe's
 * true→false flip from re-rendering the whole screen body twice on each
 * AppState return — the moment the refetch burst lands. The branch keeps
 * its own probe `refreshDisabledUntil`: its handler re-reads nothing
 * else, so the single-task deadline is exact here (Overview's
 * `CredentialCheckingGate`, ported).
 */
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

/* ---------------------------------------------------------------- screen -- */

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
  // Single-entry Connect, mirroring ManagementGate (and Overview's copy of
  // it): the first press arms the ref and further presses are dropped until
  // this screen regains focus (the user came back from /connect, so a press
  // now is a fresh intent). The reset is keyed on the focus *transition*
  // via `useIsFocused`, so a legitimately fast round-trip — push, back,
  // press again — is never blocked. Without it a fast double-tap stacks two
  // Connect screens whose single `router.back()` on success would strand
  // the duplicate.
  const isFocused = useIsFocused();
  // App-foreground signal for the breakdown latch below: backgrounding the
  // app on this same tab never flips nav focus, yet `useRefetchOnTabReturn`
  // fires its series refetch on the foreground edge — so the latch must
  // re-arm on the full focused && app-active edge, not nav focus alone
  // (Overview's `appActive` precedent).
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
  // The donut's measured width is owned by the donut leaves below
  // (`DonutChartBox` / `DonutSkeleton`), not by this screen: a width state
  // here re-rendered the whole 2,500-line screen body on every real width
  // change (rotation, split-screen drag) just to resize a ≤248pt ring —
  // the same reason `TimeSeriesChart` measures internally.
  // Busy state for an explicit retry from the checking gate below. The
  // store's `isRevalidating` only covers a probe against an *already
  // connected* credential; a first check (or a checking state carrying a
  // stored profile) never sets it, so keying the retry button off it alone
  // left the button enabled with no progress while the probe ran — and the
  // next tap claimed a fresh supersession token over the one in flight.
  const credentialRetryInFlightRef = useRef(false);
  const [credentialRetrying, setCredentialRetrying] = useState(false);
  const [clipboardRetrying, setClipboardRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (credentialRetryInFlightRef.current) return;
    // The checking gate's pull-to-refresh lands here too, so the
    // Retry-After gate must live in the handler, not only in the
    // ErrorState button (which the pull bypasses entirely): every pull
    // inside the named window would otherwise re-fire `GET /key` and earn
    // a fresh full deadline. Mirrors Overview's handler.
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
      // No advertised total, but prompt + completion are advertised:
      // `adaptRows` synthesises `tokens_total` per row from those two (only
      // when *both* are reported), so the Tokens metric reads totals the
      // same screen already publishes in the per-request card instead of
      // declaring the metric unreported.
      tokens:
        pick(METRIC_DEFS.tokens.candidates) ||
        (knownMetrics?.has('tokens_prompt') && knownMetrics?.has('tokens_completion')
          ? 'tokens_total'
          : ''),
      latency: pick(METRIC_DEFS.latency.candidates),
    };
  }, [knownMetrics]);

  /**
   * The token columns the rankings are ordered by when spend ties at zero.
   * `buildRanked` reads prompt + completion tokens, falling back to a
   * server-reported `tokens_total`, so a ranking that wants its
   * `tieBreak: 'tokens'` order — and its
   * "N tok" detail — must actually request them. Filtered by the account's
   * advertised metrics like the series set below; when neither half is
   * advertised but `tokens_total` is, the total is requested instead so
   * the fallback still has tokens to read; when no token metric is
   * advertised at all the tie-break falls through to request counts
   * rather than failing the whole ranking.
   */
  const rankingTokenMetrics = useMemo((): string[] => {
    const wanted = ['tokens_prompt', 'tokens_completion'];
    if (!knownMetrics) return wanted;
    const advertised = wanted.filter((column) => knownMetrics.has(column));
    if (advertised.length > 0) return advertised;
    // Neither half is advertised, but the server-reported total is:
    // request it so the breakdown rows carry the total `buildRanked`'s
    // token fallback reads (`tokens_total`, else its `total_tokens`
    // alias), instead of ranking tokenless rows by insertion order.
    // (`seriesMetrics` already includes the resolved tokens column.)
    return knownMetrics.has('tokens_total') ? ['tokens_total'] : advertised;
  }, [knownMetrics]);

  // The series (and, below, the breakdowns) must not fire before meta
  // settles: with `knownMetrics === null` the metric list is the unfiltered
  // fallback candidates, and the moment meta lands the renegotiated list
  // changes the fingerprint — TanStack abandons the in-flight heavy POST for
  // a second one under the new key, on every cold launch (meta is
  // account-scoped, day-cached server-side but never persisted here). The
  // 3s fallback (the breakdown latch's bound below) keeps a hung or
  // retrying meta — or an offline-paused one that never settles to
  // `isError` — from stranding the hero: after it, the fallback candidates
  // fire as before, and offline still renders via the `isOfflinePending`
  // states (a paused query simply stays pending). Keyed per credential
  // episode so a reconnect re-gates.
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
  const metaGateOpen = metaSettled || metaFallbackReleased;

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
      // BYOK spend must ride along: `summarizeRows`' free-spend gate only
      // engages its BYOK limb when a row actually reports a BYOK column,
      // so without this metric a BYOK-only window ($0 credit spend,
      // positive BYOK requests) reads as measured-free in the hero and
      // in the chart's "All requests free" empty state (Overview's
      // `OVERVIEW_STAT_METRICS` carries it for the same reason). Filtered
      // by the account's advertised metrics below like every other
      // candidate; where meta does not advertise it the limb stays inert
      // rather than failing the whole series read.
      METRICS.byokUsage,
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
    // Gated on meta settling (above): firing on the warm tick with the
    // fallback metric names re-keys once meta lands and doubles the launch
    // POST.
    enabled: queriesEnabled && metaGateOpen,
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
  const latchEpisode = metaEpisode;
  const [breakdownsReady, setBreakdownsReady] = useState(false);
  const [latchEpisodeSeen, setLatchEpisodeSeen] = useState(latchEpisode);
  // The series settle stamp the latch is armed against: the latch releases
  // only when the series settles *again* past this stamp (a success stamps
  // `dataUpdatedAt`, a failure `errorUpdatedAt`). A boolean "settled" latch
  // cannot re-arm, because the previous window's success stays `isSuccess`
  // forever — the stamp is what makes a re-arm wait for a genuinely new
  // settle instead of releasing in the same render it was reset.
  // (Overview's `secondaryReady` latch, ported.)
  const [latchSeriesStamp, setLatchSeriesStamp] = useState(0);
  const seriesLatchStamp = Math.max(
    seriesQuery.dataUpdatedAt || 0,
    seriesQuery.errorUpdatedAt || 0
  );
  // Render-phase adjustment (the `useTabWarm`/`frozenSeries` pattern):
  // a new episode re-arms the latch before the commit that would otherwise
  // enable the breakdowns on the new epoch's query keys.
  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setBreakdownsReady(false);
    setLatchSeriesStamp(0);
  }
  if (!breakdownsReady && seriesLatchStamp > latchSeriesStamp) setBreakdownsReady(true);
  // Re-arm on a return whose series data is older than the analytics
  // staleTime — the same burst the latch exists to prevent at launch recurs
  // on every return otherwise: `useRefetchOnTabReturn` refires the series
  // and every already-enabled breakdown in one commit, during the
  // tab-transition animation. The edge is the full foreground pair
  // (`isFocused && appActive`), not nav focus alone: backgrounding and
  // foregrounding on this same tab never flips `useIsFocused`, yet the
  // refetch fires on that foreground edge too, so a focus-only latch
  // stayed released through exactly the resume burst it exists to
  // prevent (Overview's `latchForeground` precedent). Render-phase, like
  // the episode reset above, so the breakdown queries are disabled *in
  // the return commit itself* and their tab-return refetch sees
  // `enabled: false`. A quick return with fresh series data keeps the
  // latch armed — nothing is stale, so nothing bursts.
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
  // Meta-gated too (above): a breakdown fired on fallback columns re-keys
  // when meta renegotiates them, the same duplicated POST as the series.
  const breakdownsEnabled = queriesEnabled && breakdownsReady && metaGateOpen;

  // Hoisted once for the ranked model rows' vendor marks, so nine logos are
  // one map build rather than nine query subscribers (VendorLogo `icons`).
  // Gated on the breakdowns latch, not the bare warm tick (Overview's
  // `secondaryAnalyticsEnabled` gate): the marks only brand rows the
  // breakdown reads produced, no logo can render until the latch releases
  // and that read settles anyway, and a disconnected/ungated tab has no
  // rows to brand — fetching the public icon catalog earlier spends the
  // radio on artwork nothing on screen can show, in the same burst the
  // latch exists to spread.
  // One observer for the map and its success stamp (`retryKey`, folded
  // into every logo's failed-URI key: a refetch that re-reads the same
  // URLs after a transient failure must re-enable them in place, and
  // only a changed stamp says "the read worked this time"). Two separate
  // subscriptions each carried their own tab-return edge and called
  // `refetch()` in the same flush, racing cancel/restart — the
  // single-observer WithMeta hook is the Overview/models precedent.
  const { icons: providerIcons, dataUpdatedAt: providerIconsUpdatedAt } =
    useProviderIconsWithMeta(breakdownsEnabled);

  // Carry the window with the data, as Overview does. While a range switch
  // is in flight `seriesQuery.data` still holds the *previous* window's
  // rows, but `timeRange` above is already the new window — rebuilding the
  // series against it clamps every out-of-window bucket into the new first
  // bucket, fabricating the first point, the peak and the caption. The
  // frozen `{rows, timeRange}` pair below (declared after the row memos it
  // snapshots) keeps the chart, its peak and its label describing the
  // window the rows were actually read over — while placeholder data is
  // served, and when the switch itself fails. (Metric switches are
  // unaffected: they re-read a column of the same rows, so the frozen grid
  // still applies.)

  // Breakdown wire lists go through the same sanitisation as the series
  // set (`sanitizeBreakdownMetrics`): no empty-string metric when meta
  // advertises no candidate, and no unadvertised `byok_usage`.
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

  const modelQuery = useAnalytics({
    tier,
    range,
    timeRange,
    // `byok_usage` rides along so the ranking rows carry the same BYOK
    // column the series summary's free-spend gate reads (see
    // `seriesMetrics`); a column nobody requested reads back absent.
    metrics: breakdownMetrics,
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
      // A query still inside its server-named Retry-After wait is not
      // re-fired (see `retryAfterWaiting`): `settleOrPaused` still runs on
      // whatever remains — including nothing — so the latch always
      // releases instead of spinning over queries nobody is refetching.
      const tasks = [seriesQuery, modelQuery, providerQuery, keyQuery, metaQuery]
        .filter((q) => q.isEnabled && !retryAfterWaiting(q.error))
        .map((q) => q.refetch());
      await settleOrPaused(queryClient, tasks);
    } finally {
      refreshInFlightRef.current = false;
      setRefreshing(false);
    }
  }, [queryClient, seriesQuery, modelQuery, providerQuery, keyQuery, metaQuery]);

  // Programmatic refetches (tab return, reconnect, window focus) have no
  // pull gesture, so without this derived flag they were invisible: retained
  // figures silently changed — or silently failed — while `refreshing`
  // stayed false. Mirrors Overview's `refreshBusy`: any query re-reading
  // *with data already on screen* (never a first load, never placeholder
  // rows, which carry the previous window's own "Previous window" label).
  const backgroundRefreshing = [seriesQuery, modelQuery, providerQuery, keyQuery, metaQuery].some(
    (q) => q.isFetching && q.data !== undefined && !q.isPlaceholderData
  );
  const screenRefreshing = refreshing || backgroundRefreshing;

  // No screen-wide pull deadline on the main branch: `refresh` above
  // already gates every read per query, so a max-across-reads deadline
  // at the `Screen` would disable the whole pull — silently, with no
  // spinner — for minutes because one opportunistic read is in its
  // Retry-After window, a gate strictly more restrictive than the
  // handler it protects. The handler's per-query gate is the
  // correctness layer here; the single-task checking branch
  // (`CredentialCheckingGate`) keeps its own deadline because its
  // handler re-reads nothing else. (Overview's main branches, ported.)

  /* --------------------------------------------------------------- data -- */

  // `adaptRows` synthesises `tokens_total` centrally (both halves reported,
  // no reported total of its own), so the series rows need no local copy.
  const seriesRows = useMemo(() => adaptRows(seriesQuery.data?.rows ?? []), [seriesQuery.data]);
  const modelRows = useMemo(() => adaptRows(modelQuery.data?.rows ?? []), [modelQuery.data]);
  const providerRows = useMemo(
    () => adaptRows(providerQuery.data?.rows ?? []),
    [providerQuery.data]
  );
  const keyRows = useMemo(() => adaptRows(keyQuery.data?.rows ?? []), [keyQuery.data]);

  /**
   * The last settled `{rows, window}` pair, frozen under its credential
   * episode — the Overview `frozenOverview` pattern carried over to rows.
   * Freezing the window alone was not enough: placeholder data is only
   * served while the new read is pending, so a *failed* switch (or a failed
   * bucket roll at UTC midnight, with no user action at all) dropped
   * `data` to `undefined` and collapsed the chart to an ErrorState even
   * though the previous window was on screen a moment earlier. Rendering
   * the frozen rows on the frozen grid keeps every figure describing the
   * window it was read over, under its own "Previous window" scope. A
   * same-window background failure keeps `data`, so it never reaches the
   * frozen branch; an epoch/tier change discards the pair, never rendering
   * one credential's rows under another.
   *
   * Render-phase adjustments (the `useNowBucket` pattern): a settled read
   * re-freezes the pair before the commit that renders it, so a later
   * placeholder render already holds the previous pair.
   */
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
      // Captured at freeze time (the `FrozenRowsPair` shape): while the
      // frozen window is displayed, the truncation notice must read this
      // flag, not the requested window's — whose read may have failed
      // (`data === undefined`) or settled on a different cap state.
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
  /** A failed switch/roll: the frozen previous window is what is on screen. */
  const showingFrozenAfterFailure = seriesFailedNoData && displayedFrozenSeries !== null;
  const isWeeklyRange = displayedRange.granularity === 'week';
  /**
   * The hero is on its previous window — switching (placeholder rows) or
   * retained after a failed switch/roll. While this holds, every breakdown
   * is held to the same window: a breakdown that settles on the requested
   * window early keeps rendering its frozen pair under "Previous window"
   * until the hero lands, and a breakdown whose own switch fails renders
   * its frozen pair instead of an `ErrorState` discarding retained rows.
   * Query enablement (latency column, provider dimension) still keys off
   * the *requested* range above; only display gates read the displayed one.
   */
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
  // A breakdown whose first-ever settle lands on the new window while the
  // hero is still on the previous one never froze a pair (`canFreeze` was
  // gated off throughout), so it would render new-window rows under a
  // previous-window hero with no scope label — one screen, two windows.
  // Held in its skeleton while the hero is merely placeholder-pending;
  // after a *failed* switch the new rows are valid data, so they render
  // with the requested window named in the scope instead. (Overview's
  // `modelsHeldForHeroWindow`/`modelsShowRequestedScope`, per breakdown.)
  const modelSettledOnNewWindow = modelQuery.data !== undefined && !modelQuery.isPlaceholderData;
  const providerSettledOnNewWindow =
    providerQuery.data !== undefined && !providerQuery.isPlaceholderData;
  const keySettledOnNewWindow = keyQuery.data !== undefined && !keyQuery.isPlaceholderData;
  // A hero read paused offline mid-switch never settles while paused, so a
  // held breakdown would pulse its skeleton forever (`isPlaceholderData`
  // persists indefinitely). Offline is the exception to holding: the
  // settled new-window rows render under their requested-window scope —
  // the same words the after-failure path uses — instead of a skeleton
  // announcing "Loading…" to assistive technology until reconnect. The
  // hero placeholder has no `isPending` (placeholder data is a success
  // status), so paused/offline is read from `fetchStatus`/`online`
  // directly, as `isOfflinePending` composes them.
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
  /** A breakdown's own failed switch: frozen rows on screen, failure unsaid. */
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
        // The displayed (possibly frozen previous) window — never the
        // freshly selected one while placeholder rows are on screen.
        range: displayedRange,
        // Only a *rate* metric needs weighting; for a total the weight would
        // be 1 anyway, and this keeps the additive path untouched.
        weightColumn:
          def.aggregate === 'mean' && columns.requests.length > 0 ? columns.requests : undefined,
        // A rate metric is a rate series even when no request column exists
        // to infer one from (no weight to weight by): unreported latency
        // buckets must read as gaps (`null`), never as measured 0 ms.
        isRate: def.aggregate === 'mean',
        // Count metrics floor at zero (a negative bucket count is
        // impossible — `summarizeRows` floors the headline totals the
        // same way); spend stays signed so refunds still plot negative,
        // and latency is a rate/mean, unaffected.
        nonNegative: metric === 'requests' || metric === 'tokens',
      }),
    [displayedSeriesRows, metricColumn, displayedRange, def.aggregate, columns.requests, metric]
  );

  /*
   * See the note on Overview: the chart memoises its path, its accessibility
   * summary and its pan gesture on these two arrays, and inline `.map()`
   * allocated new ones on every render, so none of those memos ever hit.
   */
  const chartTimestamps = useMemo(() => series.points.map((p) => p.t), [series]);
  // `plottableValues`, not a bare `p.v` map: an unreported rate bucket keeps
  // its timestamp (the axis must not compress) but reaches the chart as a
  // `null` gap the path breaks at, never as a fabricated 0.
  const chartValues = useMemo(() => plottableValues(series), [series]);

  const seriesSummary = useMemo(() => summarizeRows(displayedSeriesRows), [displayedSeriesRows]);

  /** Any displayed row reported a completion-token column (a measured 0 counts). */
  const completionReportedOnScreen = displayedSeriesRows.some(
    (row) => (readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens')) !== null
  );

  /**
   * Weight (request count) carried *only* by the trimmed trailing partial
   * bucket. `buildTimeSeries` excludes that bucket's weight from the weighted
   * mean, so when counts exist only there the mean is `null` — and the honest
   * caption is "counts were reported only in the current partial period",
   * not "no request counts reported". The builder exposes this as a typed
   * field on every series it returns, so read it directly.
   */
  const trimmedWeight = series.trimmedWeight;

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
      buildRanked(displayedModelRows, {
        dimension: DIMENSIONS.model,
        valueColumn: columns.spend,
        collapseRest: false,
        tieBreak: 'tokens',
      }),
    [displayedModelRows, columns.spend]
  );
  // The bars are the donut's full ranking folded — one `buildRanked` read,
  // collapsed client-side — not a second query-shaped ranking over the same
  // rows. `collapseRanked` is the fold `buildRanked` itself applies, so the
  // bars and the donut can never disagree about an item's value or order.
  const modelBars = useMemo(() => collapseRanked(modelItems, BAR_LIMIT), [modelItems]);

  // Positive-only total: the donut gate/centre must agree with the donut's
  // own filtered total, so a refunded model cannot hide real positive spend.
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

  // Per-ranking spend presence, read from each ranking's own adapted rows
  // (see `rowsReportSpend`): `buildRanked`'s return shape is unchanged, so
  // the reported/unreported distinction the values alone cannot carry is
  // computed here, at the call sites that act on it — re-valuation below,
  // the "All $0 · ranked by …" captions, and the donut's empty branches.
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
  // `keyBars` already carry centrally masked labels (`buildRanked` masks
  // the apiKey dimension unconditionally — see the note where the local
  // mask copy used to live).
  const keyDisplay = useMemo(
    () => revalueZeroSpend(keyBars, 'requestCount', keySpendReported),
    [keyBars, keySpendReported]
  );

  // The metric that actually ordered each ranking when spend cannot, gated
  // on the displayed bars' own sums (Overview's `rankingRankedByTokens`
  // parity): `buildRanked`'s token tie-break only orders while reportable
  // tokens differ — both halves reported, else tokens fold to 0 and the
  // fall-through is request count, then key. A caption must therefore claim
  // "ranked by tokens" only over a positive token sum, "by requests" only
  // over a positive request sum, and neither over an all-zero tie (the
  // order there is alphabetical, which no caption here names). The same
  // values feed `RankedBars`' `rankedBy`, so sighted and spoken orders
  // agree — including model bars, which previously defaulted to "by spend"
  // over $0.00 rows exactly when spend was unreported.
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
  // Spoken ordering for `RankedBars` (`rankedBy`): the re-valued metric when
  // spend was reported at zero, else the tie-break that actually ordered
  // the rows, else spend itself.
  const modelRankedBy =
    modelDisplay.metric ??
    (modelSpendReported ? 'spend' : modelSums.tokens > 0 ? 'tokens' : 'requests');
  const providerRankedBy =
    providerDisplay.metric ??
    (providerSpendReported ? 'spend' : providerSums.tokens > 0 ? 'tokens' : 'requests');
  const keyRankedBy = keyDisplay.metric ?? (keySpendReported ? 'spend' : 'requests');

  // The model bars share the donut's query, which owns the failure, so in
  // the two states where the bars body renders *nothing* (offline-pending,
  // and settled with no data) the section header must not strand over a
  // blank body either — a bare "Spend by model" reads as the provider
  // section's heading. Branch precedence mirrors the body below it:
  // online-pending (skeleton), frozen pairs and held-for-hero skeletons
  // all keep their header.
  const modelBarsBodyHidden =
    columns.spend.length > 0 &&
    !modelShowFrozen &&
    !modelHeldForHeroWindow &&
    ((modelQuery.isPending &&
      isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online)) ||
      (!modelQuery.isPending && modelQuery.data === undefined));

  // Section titles name the ordering metric whenever spend cannot: a header
  // that still says only "Spend by model" over eight $0.00 rows claims an
  // order the rows do not have.
  const modelSectionTitle = 'Spend by model';
  const providerSectionTitle = 'Spend by provider';
  const keySectionTitle = 'Spend by API key';
  const donutSectionTitle = 'Cost share by model';
  // "All $0" is a *measured* verdict: it requires spend to have been
  // reported and every value to be exactly 0. Unreported spend folded to
  // zeros by `buildRanked` instead earns the honest in-section caption
  // ("Spend not reported — ranked by …", Overview's wording) at each
  // bars header below — the $0.00 figures keep rendering, but no longer
  // pose as a measured spend ranking.
  const modelAllZero =
    modelSpendReported && modelBars.length > 0 && modelBars.every((i) => i.value === 0);
  const providerAllZero =
    providerSpendReported && providerBars.length > 0 && providerBars.every((i) => i.value === 0);
  const keyAllZero = keySpendReported && keyBars.length > 0 && keyBars.every((i) => i.value === 0);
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
  // The newest failed read whose data is still on screen, kept as the
  // query itself (not just its error) for the extensions Overview's
  // `staleFailure` carries: the hero with a retained frozen window counts
  // as data-present — a failed range switch leaves `seriesQuery.data`
  // undefined on the new key while the previous window is still on
  // screen, and excluding it silenced that failure entirely (no freshness
  // flip, no `PartialNotice` below) — and the same extension covers a
  // breakdown displaying its frozen pair, whose new key likewise never
  // succeeded while its previous-window rows stay on screen; excluding
  // those left the freshness line stamping the hero's fresh success
  // ("just now") over frozen rows with no notice anywhere. The freshness
  // line stamps *that* query's last success (or its frozen pair's), not a
  // sibling's newer one.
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
      // Retained frozen pairs keep their own settle stamp: after a failed
      // switch the queries' new keys have never succeeded, and the figures
      // on screen are the previous window's — the freshness line must name
      // when *those* were read, not "not loaded yet". Included whenever
      // the frozen window is *displayed* (pending switch or failed one):
      // gating on the failure alone let a breakdown that settled on the
      // new window win `latest` below and re-date the previous window's
      // figures "just now" mid-switch (Overview's unconditional check).
      displayedFrozenSeries ? displayedFrozenSeries.updatedAt : 0,
      modelShowFrozen && frozenModel ? frozenModel.updatedAt : 0,
      providerShowFrozen && frozenProvider ? frozenProvider.updatedAt : 0,
      keyShowFrozen && frozenKey ? frozenKey.updatedAt : 0,
    ].filter((value) => typeof value === 'number' && value > 0);
    const latest = stamps.length > 0 ? Math.max(...stamps) : null;
    // While a refresh failure is being shown, the line stamps the *failed*
    // query's last success — a sibling succeeding in between must not make
    // the failed read look current. (A failed switch's series has no
    // success stamp on the new key, so this falls through to the frozen
    // window's stamp below.)
    const failedStamp = staleFailure?.dataUpdatedAt ?? 0;
    if (staleError && failedStamp > 0) return failedStamp;
    // A failed breakdown switch stamps its frozen pair's own read — the
    // new key never succeeded (no stamp of its own), and the hero's fresh
    // success stamp in `latest` must not re-date the previous-window rows
    // (Overview's frozen-breakdown branch, per breakdown).
    if (
      staleError &&
      modelFrozenFailed &&
      frozenModel &&
      staleFailure?.errorUpdatedAt === modelQuery.errorUpdatedAt
    ) {
      return frozenModel.updatedAt;
    }
    if (
      staleError &&
      providerFrozenFailed &&
      frozenProvider &&
      staleFailure?.errorUpdatedAt === providerQuery.errorUpdatedAt
    ) {
      return frozenProvider.updatedAt;
    }
    if (
      staleError &&
      keyFrozenFailed &&
      frozenKey &&
      staleFailure?.errorUpdatedAt === keyQuery.errorUpdatedAt
    ) {
      return frozenKey.updatedAt;
    }
    // While the retained previous window is displayed (switch in flight
    // or switch failed), the line stamps that window's own read: a
    // sibling succeeding on the new window must not re-date the old one.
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

  // A failed range switch (or bucket roll) retains the frozen previous
  // window — and must *say so* inline, with a retry refetching the series:
  // sighted users see the new range selected in the Segmented with no
  // failure anywhere. No explicit `announce()` here: `staleError` now
  // treats the frozen-present series as data-present, so the
  // FreshnessNote's refresh-failed flip carries the screen-reader
  // announcement (Overview's `frozenFailureNotice`, ported).
  const frozenSwitchFailed = displayedFrozenSeries !== null && seriesFailedNoData;
  // `alert={false}`: the FreshnessNote flip above carries the announcement
  // for this failure (`staleError` treats the frozen-present series as
  // data-present), so the assertive alert would double-speak it — on web
  // as a second live-region utterance, on native as a second transition
  // announcement. The retry is likewise Retry-After-gated, in the handler
  // as well as the button: a tap inside the named wait must not re-fire
  // and earn a fresh full deadline. (Overview's `frozenFailureNotice`.)
  const frozenFailureNotice = frozenSwitchFailed ? (
    <PartialNotice
      failedCount={1}
      phrase={`Couldn't load ${timeRange.label} — showing the previous window`}
      retryAccessibilityLabel="Retry loading the requested window"
      onRetry={() => {
        if (!retryAfterWaiting(seriesQuery.error)) void seriesQuery.refetch();
      }}
      busy={seriesQuery.isFetching}
      paused={seriesQuery.fetchStatus === 'paused'}
      disabledUntil={toApiError(seriesQuery.error).retryAfterUntil}
      alert={false}
    />
  ) : null;

  // Each breakdown's own failed switch, with the hero already on the new
  // window: its frozen rows stay under "Previous window", but until now
  // nothing said the switch failed — no notice, no retry, freshness
  // stamped by the hero's fresh success. Suppressed when the hero's own
  // failure notice is already on screen (one switch failure, one notice;
  // pull-to-refresh re-reads every section anyway). `alert={false}` for
  // the same reason as the hero notice: the extended `staleFailure` flip
  // in the FreshnessNote carries the announcement. Each retry re-reads
  // only its own breakdown, gated by that read's Retry-After wait.
  const modelFailureNotice =
    modelFrozenFailed && !frozenSwitchFailed ? (
      <PartialNotice
        failedCount={1}
        phrase={`Couldn't load ${timeRange.label} — showing the previous window`}
        retryAccessibilityLabel="Retry loading the model breakdown for the requested window"
        onRetry={() => {
          if (!retryAfterWaiting(modelQuery.error)) void modelQuery.refetch();
        }}
        busy={modelQuery.isFetching}
        paused={modelQuery.fetchStatus === 'paused'}
        disabledUntil={toApiError(modelQuery.error).retryAfterUntil}
        alert={false}
      />
    ) : null;
  const providerFailureNotice =
    providerFrozenFailed && !frozenSwitchFailed ? (
      <PartialNotice
        failedCount={1}
        phrase={`Couldn't load ${timeRange.label} — showing the previous window`}
        retryAccessibilityLabel="Retry loading the provider breakdown for the requested window"
        onRetry={() => {
          if (!retryAfterWaiting(providerQuery.error)) void providerQuery.refetch();
        }}
        busy={providerQuery.isFetching}
        paused={providerQuery.fetchStatus === 'paused'}
        disabledUntil={toApiError(providerQuery.error).retryAfterUntil}
        alert={false}
      />
    ) : null;
  const keyFailureNotice =
    keyFrozenFailed && !frozenSwitchFailed ? (
      <PartialNotice
        failedCount={1}
        phrase={`Couldn't load ${timeRange.label} — showing the previous window`}
        retryAccessibilityLabel="Retry loading the per-key breakdown for the requested window"
        onRetry={() => {
          if (!retryAfterWaiting(keyQuery.error)) void keyQuery.refetch();
        }}
        busy={keyQuery.isFetching}
        paused={keyQuery.fetchStatus === 'paused'}
        disabledUntil={toApiError(keyQuery.error).retryAfterUntil}
        alert={false}
      />
    ) : null;

  // Read from the *displayed* sources, never the requested window's raw
  // query flags: while a failed switch shows the frozen previous window
  // every new query has `data === undefined`, so the requested flags
  // vanished the notice though the totals on screen are still capped —
  // and a breakdown settling on the new window while the hero is held
  // contributed its flag to a notice about previous-window rows.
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
    // A retained frozen hero (+ frozen breakdowns) is on screen after a
    // failed switch even though every new-window query errored with no
    // data — that state renders the previous window, not this wipe.
    !displayedFrozenSeries &&
    !anySectionData &&
    erroredSections.length >= 3 &&
    erroredSections[0]?.error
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
  // Displayed window, not requested: a 30D→90D switch (pending or failed)
  // keeps the frozen 30D latency on screen under "Previous window" — it
  // must not dash and claim 90-day unavailability for data in hand. The
  // reverse (90D→30D, requested within the cap while a frozen 90D window
  // with no latency column is displayed) must not claim it either: the
  // user just selected 30D and its latency is loading — the chart's
  // placeholder skeleton says so, and the headline falls to its
  // loading/no-value cause instead of "not fetched over 90 days".
  const latencyUnavailable =
    metric === 'latency' &&
    !displayedWithin31Days &&
    !(within31Days && (seriesQuery.isPlaceholderData || showingFrozenAfterFailure));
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
  /**
   * The one sentence under (and inside the label of) the headline. When a
   * figure exists it defines the metric — dynamically for Spend:
   * `total_usage` is credits *plus* estimated BYOK provider cost (see
   * `lib/analytics/summary.ts`), so the static "Credits charged" line
   * understated what the picked column counts; the `cost`/`usage`
   * fallbacks are credits only and keep that wording. When no figure can
   * be stated it instead names the actual cause — the 31-day ceiling, a
   * column absent from meta, no row carrying the column, or a rate with
   * no weights — per `metricUnavailable`'s four reasons above, in that
   * priority order. One source feeds the visible caption, the headline's
   * accessibility label and the metric-switch announcement, so the three
   * can never disagree about why (or whether) there is a figure.
   */
  const baseExplain =
    metric === 'spend' && metricColumn === 'total_usage'
      ? 'OpenRouter credits plus estimated BYOK provider cost where used, across every model and provider in this range, in USD.'
      : def.explain;
  // "Reported no…" is a claim about data actually received: a series read
  // that failed first-load (or is paused offline) beside succeeded
  // breakdowns must not borrow its measured-looking verdict — the chart
  // correctly shows its ErrorState there. Data received means this
  // window's rows, placeholder rows, or the frozen pair retained after a
  // failed switch (received on the previous window, displayed under its
  // own scope).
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
  /**
   * Activity exists, but only inside the trimmed trailing partial bucket:
   * the headline (a `windowTotal`-based figure) shows it while the chart's
   * usable points are all zero. Without this branch the chart fell into the
   * "recorded nothing" empty state beside a headline showing that very
   * spend. For a rate metric the bucket may carry weight but a zero value,
   * so a positive `trimmedWeight` counts too. Mirrors Overview's
   * `trimmedOnlyActive` panel.
   */
  const trimmedOnlyActive =
    !hasData &&
    series.trimmedPartialBucket &&
    (series.trimmedBucketValue !== 0 || (def.aggregate === 'mean' && trimmedWeight > 0));
  /**
   * Net-zero spend activity: charges and refunds cancelled per bucket, so
   * every plotted bucket is zero while requests really happened. The
   * empty panel below must then say *net* zero — "recorded nothing"
   * would contradict the activity beside it, and the free-spend panel
   * above already owns the every-row-reported-zero case (`spendFree`).
   * Gated on reported, activity-bearing spend (`spendIsZero` requires a
   * reported spend column totalling exactly 0). Mirrors Overview's
   * `netZeroSpendWindow` panel.
   */
  const netZeroSpend = metric === 'spend' && seriesSummary.hasActivity && seriesSummary.spendIsZero;
  /**
   * First load of the series: no rows, no placeholder, nothing frozen — the
   * headline must read as *loading* (a skeleton), never as the settled
   * measured-looking "—" `metricUnavailable` produces while `hasValue` is
   * still false.
   */
  const seriesPendingFirstLoad = seriesQuery.isPending && !displayedFrozenSeries;
  // Paused offline on first load the skeleton would pulse "Loading spend"
  // forever beside succeeded breakdowns, while the chart swaps to its
  // offline state: the headline instead settles on its neutral offline
  // dash (`headlineExplain` above) — announced once, not pulsed at AT.
  const seriesFirstLoadOfflinePending = seriesPendingFirstLoad && seriesFirstLoadOffline;
  /**
   * The conditions the chart is rendered under, named once: a successful read
   * that carried the metric's column and recorded something in it. The caption
   * under the chart belongs to the same set — a shape sentence about an
   * all-zero series, or about a metric nobody reported, describes a chart that
   * is not on screen.
   */
  const chartReady =
    (seriesQuery.data !== undefined || showingFrozenAfterFailure) &&
    metricColumn.length > 0 &&
    series.hasValue &&
    hasData;
  // The previous range's rows, kept on screen while the new ones load — or
  // retained after the switch failed, when the frozen pair is the display.
  const switching = seriesQuery.isPlaceholderData;
  const previousWindow = switching || showingFrozenAfterFailure;
  // Focus lands on the chart heading's header-role title Text (forwarded
  // through `SectionHeader`'s `titleRef` below), never on a bare wrapper
  // View: an unlabelled container is not an accessibility focus stop, so
  // the remedy's focus move went nowhere a screen reader could land.
  const chartSectionRef = useRef<React.ElementRef<typeof Text>>(null);
  const remedyFocusPendingRef = useRef(false);
  const rangeRemedyFocusPendingRef = useRef(false);
  // A remedy owns the announcement for its own transition: the generic
  // metric/range effects must not speak over it in the same commit (two
  // back-to-back `announceForAccessibility` calls interrupt on iOS and
  // double-speak on Android). The remedy's `onPress` sets this token; the
  // *first* generic effect that runs in that commit consumes and suppresses
  // its own announcement, and the remedy effect (declared after the generic
  // ones) speaks once. A separate token from the focus flags matters: the
  // generic effects run *before* the remedy effects, so checking a focus
  // flag there would miss the remedy and clear it too early. Non-remedy
  // transitions (the Segmented controls) never set the token, so their
  // generic announcements still fire.
  const suppressGenericAnnounceRef = useRef(false);
  // Platform-split focus move (Sheet.tsx / Overview remedy precedent):
  // iOS `setAccessibilityFocus`, Android a `focus` accessibility event
  // via `sendAccessibilityEvent` (`setAccessibilityFocus` is an empty
  // stub there; the dispatch is best-effort and unverified on TalkBack,
  // so the remedy effects' announcements stay the fallback either way),
  // web a DOM focus. Kept local to mirror Overview's remedy exactly —
  // there is no shared focus helper to adopt yet.
  const moveFocusToChartSection = useCallback(() => {
    const node = chartSectionRef.current ? findNodeHandle(chartSectionRef.current) : null;
    const target = node ?? chartSectionRef.current;
    if (Platform.OS === 'android') {
      try {
        if (chartSectionRef.current != null) {
          AccessibilityInfo.sendAccessibilityEvent(chartSectionRef.current as never, 'focus');
        }
      } catch {
        // Best-effort: the announcement in the remedy effect below is the
        // accepted fallback when the event does not land TalkBack focus.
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
  }, []);
  const wasSwitchingRef = useRef(switching);
  const prevDisplayedLabelRef = useRef(displayedRange.label);
  // The range key at the last *settled* announce-worthy transition. A
  // bucket roll (hourly on 24H, UTC midnight otherwise) re-keys every
  // query and flips placeholder exactly like a user switch, but the range
  // key is unchanged — keyed on the key, not the label (the 90d label's
  // day span can tick at a roll while the key stands) — so a roll-only
  // flip is not a range switch and must not announce one.
  const lastSettledRangeRef = useRef(range);
  useEffect(() => {
    // Focus-gated (FreshnessNote/ErrorState precedent): NativeTabs keeps
    // every tab mounted, so an ungated effect announced a settle over
    // the *focused* sibling tab and, refs already advanced, stayed
    // silent on return. While blurred, return before advancing the refs
    // or consuming the remedy suppression — regaining focus re-runs this
    // effect (`isFocused` is a dep) and the transition announces once,
    // on the tab the user is actually looking at.
    if (!isFocused) return;
    const wasSwitching = wasSwitchingRef.current;
    wasSwitchingRef.current = switching;
    const labelChanged = prevDisplayedLabelRef.current !== displayedRange.label;
    prevDisplayedLabelRef.current = displayedRange.label;
    const rangeChanged = lastSettledRangeRef.current !== range;
    // Consume the remedy suppression before either announce below — but a
    // successful settle still records the range, or the next bucket roll
    // would read as a range change against the stale key.
    const suppress = suppressGenericAnnounceRef.current;
    if (suppress) suppressGenericAnnounceRef.current = false;
    if (!wasSwitching && switching) {
      if (!suppress && rangeChanged) {
        announce('Showing previous window while the new range loads');
      }
    } else if (labelChanged && !wasSwitching && !switching) {
      // A range switch served straight from fresh cache: `switching`
      // never flipped, so neither transition branch fires even though the
      // displayed window (and every figure) changed — back-and-forth
      // toggling within `gcTime` is the most common exploration pattern
      // and was completely silent. Announce the settled trend directly.
      // Error settles are excluded (the retained-window notice carries
      // those), as is first mount (`prevDisplayedLabelRef` starts at the
      // first label, so `labelChanged` is false there).
      if (!suppress && rangeChanged && !seriesQuery.error)
        announce(`Now showing the ${displayedRange.label} trend`);
      if (rangeChanged && !seriesQuery.error) lastSettledRangeRef.current = range;
    } else if (wasSwitching && !switching) {
      // A failed switch settles back onto the retained frozen window: it is
      // still the previous window (its scope label says so), so announcing
      // "Now showing <new range>" would name a window that never arrived —
      // and the settled key is not recorded, so the eventual successful
      // retry still announces.
      if (seriesQuery.error) return;
      if (!suppress && rangeChanged) {
        announce(`Now showing the ${displayedRange.label} trend`);
      }
      if (rangeChanged) lastSettledRangeRef.current = range;
    }
  }, [isFocused, switching, displayedRange.label, seriesQuery.error, range]);
  // The last metric this effect announced (or deliberately suppressed).
  // Seeded with the current metric on first focus without announcing;
  // afterwards only a genuine change announces. A plain blur→focus return
  // with the metric untouched is silent — unsolicited speech on every tab
  // return, doubling the range effect's own announcement when a range
  // transition also settled while blurred. (A metric cannot be changed
  // while blurred — the Segmented is unreachable — so "changed while
  // blurred" needs no catch-up announcement either.)
  const lastAnnouncedMetricRef = useRef<MetricKey | null>(null);
  useEffect(() => {
    // Focus-gated like the range effect above: while blurred, return
    // before advancing `lastAnnouncedMetricRef` or consuming the remedy
    // suppression, so a metric change's announcement fires once on
    // return (`isFocused` is a dep) instead of into the sibling tab.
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
    // Unavailable figures announce their cause with the dash (the same
    // sentence the headline label carries); an available figure keeps the
    // bare "Metric: value" shape.
    announce(
      metricUnavailable
        ? `${def.label}: ${headline}, ${headlineExplain}`
        : `${def.label}: ${headline}`
    );
  }, [metric, isFocused]); // eslint-disable-line react-hooks/exhaustive-deps
  // Both chart remedies destroy themselves when pressed — "Show requests"
  // switches the metric and "View wider range" switches the range, and
  // either outcome unmounts the focused button, so SR focus falls to the
  // top of the screen. Pending-focus flags: set by the remedy, consumed
  // once its commit lands, moving focus to the chart section (iOS
  // `setAccessibilityFocus`, Android a `focus` accessibility event, web a
  // DOM focus — `moveFocusToChartSection` above) and announcing the new
  // state on every platform, per Sheet.tsx's split — mirroring the
  // Overview remedy, for *both* call sites.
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
    // The settled *built* label of the window just opened (`timeRange` is
    // `buildTimeRange(range, bucket)`), sentence-cased — never the frozen
    // `RANGE_OPTIONS` label: `buildTimeRange('90d')` floors to a whole-week
    // grid, so it actually queries 90–97 days while the option says
    // "Last 90 days", and the remedy announcement must not contradict the
    // segmented-switch announcement (`Now showing the … trend`, which
    // reads the built label) on the same screen. The *displayed* label is
    // still the frozen previous window's in this commit, so it cannot be
    // used here either.
    announce(`Showing ${timeRange.label.charAt(0).toLowerCase()}${timeRange.label.slice(1)}`);
  }, [range, timeRange.label, moveFocusToChartSection]);
  const unit = bucketWord(displayedRange.granularity);
  /**
   * The chart caption, computed once per series+formatter: the shape, the
   * trend direction, the peak *as displayed* (with the metric formatter,
   * buckets differing only below display precision tie, and the named day
   * is the first bucket attaining the printed maximum) and how that peak
   * bucket is named. Hourly buckets carry the UTC offset (`timeZoneName`):
   * at a fall-back transition the same local hour occurs twice, and an
   * unqualified "1:00 AM" names whichever occurrence the reader assumes.
   * A tied peak names no bucket at all — only a unique displayed peak earns
   * its date. Memoised because the accessibility label, the chart's
   * accessible name and the visible caption all read it: deriving it in
   * the render body re-ran several per-bucket formatting passes over up to
   * 168 buckets on every render (observer flips, focus, poll landings).
   */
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
    // Two different causes need two different sentences (mirroring the
    // visible empty states below): an account that never reports the
    // metric, versus a range whose rows simply carried none of it. The
    // old single sentence also read "a requests metric" for plural labels
    // and asserted account-level absence from a range-level omission.
    if (metricColumn.length === 0) return 'This account does not report this metric';
    // Same received-data gate as `headlineExplain`: a failed or
    // offline-paused first load beside succeeded breakdowns has received
    // nothing to measure, so neither verdict may claim it.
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
    // The total is the headline window total, which *includes* the trimmed
    // current partial bucket when it carried activity — so the label names
    // the displayed range (the same words as the freshness suffix) and
    // says so, instead of attributing the total to completed buckets only.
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
      // The "N more" bucket, the donut's folded "Other" slice and
      // OpenRouter's `unknown` are not model ids. Validated *before* the
      // latch (mirroring Overview): a no-op press — the donut's pressable
      // `unknown` legend row — must never arm the latch against a real
      // model press landing within the same 600ms. `isSafeIdentifier`, not
      // merely a slash (Overview parity): an id carrying a lone surrogate
      // (or `%`, `?`, `#`, `..`, spaces) makes Expo Router's
      // `encodeURIComponent` throw synchronously in this handler — an
      // uncaught crash on tap — and lesser invalid ids would land on the
      // detail screen's invalid-id dead end behind a pressable chevron.
      // The slash requirement stays: `isSafeIdentifier('unknown')` is
      // true, and a slash-less key is not a model id.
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
  // Deps are the icon map ONLY. Focus/online are deliberately not passed:
  // both flip on every tab switch / connectivity flap, and a fresh callback
  // identity each time defeats `RankedBars`' row memos (leading is compared
  // by identity), re-rendering every model row — text, chevron, logo tree —
  // mid-transition. Omitting both props lets `VendorLogo` resolve the
  // signals at the leaf, so only the logo subtrees re-render on a flip.
  const modelLeading = useCallback(
    (item: RankedItem) => {
      // `__other__`, the `unknown` fallback and any other slash-less key
      // have no author to brand: render the spacer Overview renders, not a
      // fake "UN" monogram that reads as a real vendor mark on an inert row.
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
  // The one pressability rule for ranked model rows *and* the donut
  // legend (threaded into `DonutChartBox` below): sentinels and slash-less
  // keys inert, unsafe ids inert — exactly the set `openModelByKey`
  // routes, so no row renders a chevron/button its handler would refuse.
  // The chart's own exported predicate (`DonutItem` is `RankedItem`-shaped),
  // not a local copy: the row state can never drift from the donut's default
  // pressability rule. `openModelByKey` above keeps its own guard because it
  // also arms the anti-double-tap latch, which the pure predicate must not.
  const isModelPressable = useCallback((item: RankedItem) => isPressableModelItem(item), []);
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
        <SkeletonList rows={4} accessibilityLabel="Loading usage" />
      </Screen>
    );
  }
  if (!connected && credentialStatus === 'checking') {
    // Pull-to-refresh is armed only once a probe has actually failed:
    // during the error-free initial probe it would launch a second
    // `verify()` superseding the launch probe. The error branch is the
    // leaf above (it alone subscribes `isRevalidating`).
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
    // The store's error is reachable here in two states Overview already
    // surfaces: an invalid cold-launch probe (status + tier-specific error
    // set together) and a disconnect whose clipboard clear failed
    // (disconnected + a security-relevant error). Generic copy alone hid
    // both causes — the clipboard warning entirely.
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
      {/* Same tight header stack as Overview (`headerNode`, gap md): title,
          range segmented and the one freshness line sit 12pt apart, not at
          the Screen's 20pt content gap — the two tabs share this anatomy
          and must not re-space it on switch. */}
      <View style={{ gap: theme.spacing.md }}>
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
            {/* Hidden from AT (the `SectionHeader` scope treatment): the
                headline's own label already begins "Spend: …", so stating
                the metric name twice made every SR swipe hear it twice. */}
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
                  {/* Gated on `totalTokens`: the reportable total (complete
                      halves sum, else the server-reported total) — a
                      prompt-only window's partial sum must not print as
                      the confident token total. No reportable total
                      dashes (`formatTokens(null)`) and says so in its
                      label (Overview's free hero, ported). */}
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
                {/* Hidden from AT unconditionally now: the headline label
                    above carries this exact sentence (definition or
                    unavailability cause), so the visible caption is a
                    sighted duplicate — including the latency caveat,
                    which the label now carries too. */}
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
                {/* The weighted-average caveat for a rate with no weights
                    lives in `headlineExplain` above (the caption), so it
                    is not repeated here in a second tertiary line. */}
              </>
            )}
            {/* No reserved PreviousWindowNote slot here: idle it rendered a
                permanent empty 18pt line between caption and Segmented on
                every visit. The overline above carries "· previous window"
                while switching/retained (and the headline label appends
                ", showing previous window" for AT, since the overline is
                hidden from it) — the SectionHeader scope-swap idiom every
                headed section already uses. */}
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
          <View style={{ gap: theme.spacing.md }}>
            <SectionHeader
              title={`${def.label} over time`}
              scope={previousWindow ? 'Previous window' : undefined}
              titleRef={chartSectionRef}
            />
            {frozenFailureNotice}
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
                  // No retry affordance while paused: a refetch cannot run
                  // until reconnect (when TanStack resumes it automatically),
                  // so a live-looking "Try again" would be a dead button.
                  // The offline copy itself says you are offline.
                  <ErrorState
                    compact
                    announceOnMount
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    paused={seriesQuery.fetchStatus === 'paused'}
                  />
                ) : (
                  <SkeletonChart
                    height={190}
                    accessibilityLabel={`Loading ${def.label.toLowerCase()} over time`}
                  />
                )
              ) : seriesQuery.data === undefined && !showingFrozenAfterFailure ? (
                // A failed switch/roll with a frozen pair falls through to
                // the chart below: the previous window stays on screen
                // under its "Previous window" scope instead of collapsing
                // to this error. With no pair to retain (a first-load
                // failure) the error is the honest state.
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
                // Placeholder rows carry the previous column name while meta
                // renegotiates metrics: a skeleton, not a settled "no data" claim.
                // Paused offline the placeholder persists indefinitely, so
                // the same offline ErrorState as the pending branch stands
                // in — never the "reported no…" empty state below, which
                // would also be wrong for placeholder rows.
                heroPausedOffline ? (
                  <ErrorState
                    compact
                    announceOnMount
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    paused={seriesQuery.fetchStatus === 'paused'}
                  />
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
                      : // No row carried the metric: unavailable, not a
                        // measured zero. "That is a measurement, not a
                        // zero" is reserved for rows that actually carried
                        // the column (the `!hasData` panel below).
                        `This account reported no ${def.label.toLowerCase()} in this range, or did not report it at all.`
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
                // Only the trimmed partial bucket carried activity: the
                // headline above already shows it (window total), so the
                // chart must say so too — never "recorded nothing" beside
                // the figure it is denying. Wording goes through
                // `def.format` so non-spend metrics stay honest; a rate
                // metric whose counts sit only in the trimmed bucket names
                // the counts instead of a fabricated average.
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
                  // Net-zero spend (refunds cancelling charges over real
                  // activity) is not "recorded nothing": that sentence is
                  // reserved for zero-activity windows below.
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
                  formatTick={metric === 'latency' ? formatLatencyTick : undefined}
                  color={switching ? theme.colors.textTertiary : undefined}
                  accessibilityLabel={chartA11y}
                  metricLabel={def.label}
                />
              )}

              {chartReady ? (
                // The date clause names a *unique* displayed peak only
                // (`peakTies === 1`): when several buckets share the printed
                // maximum, singling out one day invents a busiest moment the
                // figures do not support. A tied peak renders as a bare
                // `peak <value>` in both the visible caption and its label.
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
                scope={
                  modelShowFrozen || modelQuery.isPlaceholderData
                    ? 'Previous window'
                    : modelShowRequestedScope
                      ? timeRange.shortLabel
                      : undefined
                }
                spokenScope={
                  !modelShowFrozen && !modelQuery.isPlaceholderData && modelShowRequestedScope
                    ? timeRange.label
                    : undefined
                }
              />
              {modelFailureNotice}
              {columns.spend.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                />
              ) : modelQuery.isPending && !modelShowFrozen ? (
                isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online) ? (
                  <ErrorState
                    compact
                    announceOnMount
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    paused={modelQuery.fetchStatus === 'paused'}
                  />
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
                // Settled on the new window while the hero is still
                // placeholder-pending on the previous one, with no frozen
                // pair to hold: keep the skeleton until the hero lands,
                // rather than mixing two windows under one header.
                <DonutSkeleton />
              ) : modelItems.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="No model spend was recorded in this range, so there is nothing to split by model."
                />
              ) : modelPositiveTotal <= 0 ? (
                // Three different reasons a ring cannot be drawn, three
                // honest states — never one bare caption covering all of
                // them. Unreported spend folds to $0 in the ranking values,
                // so it is separated first (`modelSpendReported`, read from
                // the adapted rows): only a *reported* all-zero window may
                // call itself free.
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
                  isItemPressable={isModelPressable}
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

          {/* Hidden entirely while the bars body is one of its two
              nothing-rendering states (offline-pending / no-data): the
              donut above owns that failure as the single ErrorState, and
              a header stranded over a blank body reads as the provider
              section's heading. */}
          {modelBarsBodyHidden ? null : (
            <Section>
              <View style={{ gap: theme.spacing.md }}>
                <SectionHeader
                  title={modelSectionTitle}
                  scope={
                    modelShowFrozen || modelQuery.isPlaceholderData
                      ? 'Previous window'
                      : modelShowRequestedScope
                        ? timeRange.shortLabel
                        : undefined
                  }
                  spokenScope={
                    !modelShowFrozen && !modelQuery.isPlaceholderData && modelShowRequestedScope
                      ? timeRange.label
                      : undefined
                  }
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
                  <EmptyState
                    compact
                    title="No spend to split"
                    body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                  />
                ) : modelQuery.isPending && !modelShowFrozen ? (
                  isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online) ? null : (
                    <SkeletonBars rows={4} accessibilityLabel="Loading top models" />
                  )
                ) : modelQuery.data === undefined &&
                  !modelShowFrozen ? null : modelHeldForHeroWindow ? (
                  // Held for the hero window (see the donut section): the
                  // skeleton stands until the hero lands.
                  <SkeletonBars rows={4} accessibilityLabel="Loading top models" />
                ) : // Donut owns the model read's failure (#46).
                modelBars.length === 0 ? (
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
                    isItemPressable={isModelPressable}
                  />
                )}
              </View>
            </Section>
          )}

          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title={providerSectionTitle}
                scope={
                  providerShowFrozen || providerQuery.isPlaceholderData
                    ? 'Previous window'
                    : providerShowRequestedScope
                      ? timeRange.shortLabel
                      : undefined
                }
                spokenScope={
                  !providerShowFrozen &&
                  !providerQuery.isPlaceholderData &&
                  providerShowRequestedScope
                    ? timeRange.label
                    : undefined
                }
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
              {/* The 90-day empty panel keys on *both* windows: switching
                  90D→30D (pending, or retained after failure) must show the
                  requested window's skeleton/rows/error, never "Switch to
                  30D…" advice to a user who just switched to 30D. */}
              {displayedWithin31Days || (within31Days && previousWindow) ? (
                columns.spend.length === 0 ? (
                  <EmptyState
                    compact
                    title="No spend to split"
                    body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                  />
                ) : providerQuery.isPending && !providerShowFrozen ? (
                  isOfflinePending(providerQuery.isPending, providerQuery.fetchStatus, online) ? (
                    <ErrorState
                      compact
                      announceOnMount
                      error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                      paused={providerQuery.fetchStatus === 'paused'}
                    />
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
                  // Settled on the new window while the hero is still
                  // placeholder-pending on the previous one, with no
                  // frozen pair to hold: skeleton until the hero lands.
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
                scope={
                  keyShowFrozen || keyQuery.isPlaceholderData
                    ? 'Previous window'
                    : keyShowRequestedScope
                      ? timeRange.shortLabel
                      : undefined
                }
                spokenScope={
                  !keyShowFrozen && !keyQuery.isPlaceholderData && keyShowRequestedScope
                    ? timeRange.label
                    : undefined
                }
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
                <EmptyState
                  compact
                  title="No spend to split"
                  body="This account does not report spend, so there is nothing to break down. The other metrics are unaffected."
                />
              ) : keyQuery.isPending && !keyShowFrozen ? (
                isOfflinePending(keyQuery.isPending, keyQuery.fetchStatus, online) ? (
                  <ErrorState
                    compact
                    announceOnMount
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    paused={keyQuery.fetchStatus === 'paused'}
                  />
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
                // Settled on the new window while the hero is still
                // placeholder-pending on the previous one, with no frozen
                // pair to hold: skeleton until the hero lands.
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

          {/* Below the breakdowns, and only once the series has actually
          answered: while it is loading, failed or empty there is no per-
          request shape to describe, and a card of dashes with readings
          about requests that may not have been counted yet is a claim
          about a measurement nobody has made. */}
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

/* ------------------------------------------------------------ components -- */

interface Insight {
  label: string;
  value: string;
  reading: string;
}

/** Ring size for a measured container width: 168 on a phone, up to 248. */
function donutSizeForWidth(width: number): number {
  return Math.min(248, Math.max(168, Math.round(width * 0.4)));
}

/**
 * The donut ring, owning its measured width (`TimeSeriesChart`'s internal
 * measurement, which this caller used to be the outlier against): the
 * width state lives in this leaf, so a rotation / foldable unfold /
 * split-screen drag re-renders only the ring instead of executing the
 * whole screen body to resize it. The same-width guard keeps pure
 * y-shift `onLayout`s from re-rendering even the leaf.
 */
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
  const [boxWidth, setBoxWidth] = useState(0);
  return (
    <View
      style={styles.donut}
      testID="usage-donut-box"
      onLayout={(e) => {
        const width = e.nativeEvent.layout.width;
        if (width > 0 && width !== boxWidth) setBoxWidth(width);
      }}
    >
      {/* Legend capped at 480 and centred (like the neighbouring charts'
          measure); the ring scales with the measured column — 168 on a
          phone, up to 248 on the widest content — instead of shrinking
          to a quarter of it. */}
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

/**
 * The donut's pending skeleton, owning its measured width for the same
 * reason as `DonutChartBox`: it reads the same ring size, so it cannot
 * stay coupled to a screen-root width state the ring no longer uses.
 */
function DonutSkeleton() {
  const theme = useTheme();
  const [boxWidth, setBoxWidth] = useState(0);
  const size = donutSizeForWidth(boxWidth);
  return (
    <View
      style={styles.donutSkeleton}
      testID="usage-donut-skeleton-box"
      onLayout={(e) => {
        const width = e.nativeEvent.layout.width;
        if (width > 0 && width !== boxWidth) setBoxWidth(width);
      }}
    >
      <SkeletonPulse
        style={{ gap: theme.spacing.lg, alignItems: 'center' }}
        accessibilityLabel="Loading spend split"
      >
        <Skeleton width={size} height={size} radius={theme.radius.lg} />
        {/* The legend block, at the real legend's measure (six pressable
            rows, minHeight 44, gap 6 = 294pt): the pulse's `lg` gap stands
            in for the legend's 12pt marginTop, so the donut landing does
            not jump the breakdown by the ~136pt the old 13pt lines
            undershot it by. */}
        <View style={{ width: '100%', maxWidth: 480, gap: 6 }}>
          {[260, 240, 260, 220, 260, 200].map((w, i) => (
            <Skeleton key={i} width={w} height={44} />
          ))}
        </View>
      </SkeletonPulse>
    </View>
  );
}

/**
 * Cost per request, tokens per request and the reasoning share, each with the
 * sentence that says what the number *means*. A bare ratio on a spend screen is
 * trivia; the ratio plus its reading is a decision.
 */
function InsightCard({
  summary,
  busy = false,
  completionReported,
}: {
  summary: ReturnType<typeof summarizeRows>;
  busy?: boolean;
  /**
   * Whether any displayed row reported a completion-token column at all
   * (a measured 0 counts) — read from the rows at the call site, where
   * reported-ness is still visible. The summary's 0 completion sum cannot
   * carry it: "no output tokens" and "output tokens never reported"
   * total identically, and the reasoning reading below must not assert
   * the first about the second.
   */
  completionReported: boolean;
}) {
  const theme = useTheme();

  // "Free in this window" keys on `summary.spendFree` (the per-row
  // reported-zero gate), not `costPerRequest === 0`: a net-zero refund
  // window also averages $0.00 per request, and refunds cancelling is
  // not free traffic.
  const insights: Insight[] = [
    {
      label: 'Cost per request',
      value: formatMoney(summary.costPerRequest),
      // Presence before the request-count branches: with spend unreported
      // `costPerRequest` is `null` for the *spend* reason, and a reading
      // that blames the request count ("No requests in this range") states
      // the wrong cause when requests were in fact reported.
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
      // Same presence-first ordering: no reportable token total (neither
      // a complete halves pair nor a server-reported total) makes
      // `tokensPerRequest` `null` for the *tokens* reason, whatever the
      // request count did.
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
      // Branched on completion *reported-ness*, not the 0 sum: a
      // prompt-only window (completion column never reported) totals
      // `completionTokens === 0` identically to a measured zero, and only
      // the second may claim there was nothing to divide out.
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
      {/* No PreviousWindowNote here: idle it renders its permanent empty
          footnote slot, leaving a dead gap under the heading on every
          visit. The scope swap carries the state instead, as every other
          headed section does. */}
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
  /**
   * Requests/tokens promoted beside a demoted zero-spend hero. Wraps like
   * Overview's stat grid: at large Dynamic Type a 7-digit request count and
   * a compact token figure exceed one row, so each Stat yields to the next
   * line instead of being pushed off the right padding. The 16pt gap is
   * `theme.spacing.lg` (Overview's stat-grid parity), applied inline where
   * the theme is in scope: 47% + 47% + 16 fits a 328pt phone column
   * (2×154+16=324), where the old 32pt gutter needed 533pt and stacked the
   * pair on every phone.
   */
  promotedRow: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 8 },
  promotedStat: { flexBasis: '47%', flexGrow: 1, minWidth: 0 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 12 },
  noteText: { flex: 1 },
  /** Keeps the folded "N more" label aligned with logo-led model rows. */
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
