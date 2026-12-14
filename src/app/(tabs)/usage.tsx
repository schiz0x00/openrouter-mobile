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

import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import {
  adaptRows,
  DIMENSIONS,
  findBucketColumn,
  parseBucket,
  readNumber,
  type AnalyticsRow,
} from '../../lib/analytics/rows';
import {
  buildRanked,
  buildTimeSeries,
  collapseRanked,
  describeShape,
  peakPoint,
  peakTieCount,
  plottableValues,
  type RankedItem,
  trendDirection,
  trendWord,
} from '../../lib/analytics/series';
import { summarizeRows } from '../../lib/analytics/summary';
import {
  bucketKey,
  buildTimeRange,
  formatBucketLabel,
  formatLastUpdated,
  formatTimestamp,
  granularityToMs,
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

/**
 * Invisible format characters `readString` retains (zero-width space/joiner,
 * word joiner, BOM, bidi marks, soft hyphen, variation selectors, combining
 * enclosing marks and the Unicode tag characters). A raw key id interleaved
 * with these must still be recognised as a raw id — the anchored 64-hex test
 * alone missed exactly that shape, and the full hash reached the visible
 * label. The primary identifier cleaning now lands in
 * `lib/analytics/rows.ts` (`readIdentifierString`/`buildRanked`); this wider
 * set is the defence-in-depth copy for a label that reaches this screen by
 * any other path, kept in step with the rows strip sets.
 */
const INVISIBLE_CHARS = /[​-‏⁠-⁤­؜᠎⃐-⃿︀-️﻿\u{E0001}\u{E0020}-\u{E007F}]/gu;

function stripInvisibles(value: string): string {
  return value.replace(INVISIBLE_CHARS, '');
}

/**
 * Masks a per-key label that *is* the raw `api_key_id`, whatever its shape:
 * the analytics id may be a numeric id or a 64-hex hash, and with no label
 * column `readDimensionLabel` falls back to the raw id itself, so
 * `label === key` (after stripping invisibles) is the fallback signal. A
 * 64-hex hash keeps its last four characters; a numeric/short id emits a
 * plain mask, because a last-4 suffix on a short id exposes nearly all of
 * it. Server-supplied names (`api_key_id_label`) never equal the key, so
 * they pass through untouched. Centralising this in `buildRanked` for the
 * apiKey dimension is the spillover; until then this screen masks locally —
 * the caption on the section promises exactly this.
 */
function maskApiKeyLabel(item: RankedItem): RankedItem {
  const cleanLabel = stripInvisibles(item.label);
  if (/^[a-f0-9]{64}$/i.test(cleanLabel)) {
    return { ...item, label: `Key ••••${cleanLabel.slice(-4)}` };
  }
  if (cleanLabel === stripInvisibles(item.key)) {
    return { ...item, label: 'Key ••••' };
  }
  return item;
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
  // Keyed on `queriesEnabled`, not the bare warm tick: the marks only brand
  // rows the analytics queries produced, and a disconnected/ungated tab has
  // no rows to brand — fetching the public icon catalog for the gate states
  // spends the radio on artwork nothing on screen can show.
  const providerIcons = useProviderIcons(queriesEnabled);

  // Single-entry Connect, mirroring ManagementGate (and Overview's copy of
  // it): the first press arms the ref and further presses are dropped until
  // this screen regains focus (the user came back from /connect, so a press
  // now is a fresh intent). The reset is keyed on the focus *transition*
  // via `useIsFocused`, so a legitimately fast round-trip — push, back,
  // press again — is never blocked. Without it a fast double-tap stacks two
  // Connect screens whose single `router.back()` on success would strand
  // the duplicate.
  const isFocused = useIsFocused();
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
  // Measured width of the donut's container, so the ring can scale with the
  // (capped) content column like every neighbouring chart instead of staying
  // a fixed 168pt while the legend stretches edge to edge. 0 until laid out,
  // which clamps to the previous phone size.
  const [donutBoxWidth, setDonutBoxWidth] = useState(0);
  const donutSize = Math.min(248, Math.max(168, Math.round(donutBoxWidth * 0.4)));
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
  // Render-phase adjustment (the `useTabWarm`/`frozenSeries` pattern):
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
  // bucket, fabricating the first point, the peak and the caption. The
  // frozen `{rows, timeRange}` pair below (declared after the row memos it
  // snapshots) keeps the chart, its peak and its label describing the
  // window the rows were actually read over — while placeholder data is
  // served, and when the switch itself fails. (Metric switches are
  // unaffected: they re-read a column of the same rows, so the frozen grid
  // still applies.)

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
    setFrozenSeries({ rows: seriesRows, timeRange, epoch, tier });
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
      }),
    [displayedSeriesRows, metricColumn, displayedRange, def.aggregate, columns.requests]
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

  /**
   * Weight (request count) carried *only* by the trimmed trailing partial
   * bucket. `buildTimeSeries` excludes that bucket's weight from the weighted
   * mean, so when counts exist only there the mean is `null` — and the honest
   * caption is "counts were reported only in the current partial period",
   * not "no request counts reported". Prefer a `trimmedWeight` the series
   * builder itself exposes when it lands (spillover); otherwise recompute it
   * from the rows with the builder's own rules (reported latency only,
   * negative weights skipped, bucket-anchored placement).
   */
  const trimmedWeight = useMemo((): number => {
    const declared = (series as { trimmedWeight?: unknown }).trimmedWeight;
    if (typeof declared === 'number' && Number.isFinite(declared)) return declared;
    if (!series.trimmedPartialBucket || def.aggregate !== 'mean') return 0;
    const lastPoint = series.points[series.points.length - 1];
    if (!lastPoint) return 0;
    const trimmedStart = lastPoint.t + granularityToMs(displayedRange.granularity);
    const weightColumn = columns.requests;
    if (weightColumn.length === 0) return 0;
    let sum = 0;
    for (const row of displayedSeriesRows) {
      if (columns.latency.length > 0 && readNumber(row, columns.latency) === null) continue;
      const weight = readNumber(row, weightColumn);
      if (weight === null || weight < 0) continue;
      const bucketColumn = findBucketColumn(row);
      const date = bucketColumn ? parseBucket(row[bucketColumn]) : null;
      if (!date) continue;
      if (bucketKey(displayedRange.start, displayedRange.granularity, date) >= trimmedStart) {
        sum += weight;
      }
    }
    return sum;
  }, [
    series,
    displayedSeriesRows,
    displayedRange,
    def.aggregate,
    columns.requests,
    columns.latency,
  ]);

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

  // Per-ranking spend presence, read from each ranking's own adapted rows
  // (see `rowsReportSpend`): `buildRanked`'s return shape is unchanged, so
  // the reported/unreported distinction the values alone cannot carry is
  // computed here, at the call sites that act on it — re-valuation below,
  // the "All $0 · ranked by …" captions, and the donut's empty branches.
  const modelSpendReported = rowsReportSpend(modelRows, columns.spend);
  const providerSpendReported = rowsReportSpend(providerRows, columns.spend);
  const keySpendReported = rowsReportSpend(keyRows, columns.spend);

  const modelDisplay = useMemo(
    () => revalueZeroSpend(modelBars, 'tokens', modelSpendReported),
    [modelBars, modelSpendReported]
  );
  const providerDisplay = useMemo(
    () => revalueZeroSpend(providerBars, 'tokens', providerSpendReported),
    [providerBars, providerSpendReported]
  );
  const maskedKeyBars = useMemo(() => keyBars.map(maskApiKeyLabel), [keyBars]);
  const keyDisplay = useMemo(
    () => revalueZeroSpend(maskedKeyBars, 'requestCount', keySpendReported),
    [maskedKeyBars, keySpendReported]
  );

  // Section titles name the ordering metric whenever spend cannot: a header
  // that still says only "Spend by model" over eight $0.00 rows claims an
  // order the rows do not have.
  const modelSectionTitle = 'Spend by model';
  const providerSectionTitle = 'Spend by provider';
  const keySectionTitle = 'Spend by API key';
  const donutSectionTitle = 'Cost share by model';
  // "All $0" is a *measured* verdict: it requires spend to have been
  // reported and every value to be exactly 0. Unreported spend folded to
  // zeros by `buildRanked` earns no caption claiming a ranked-by order.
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
   * Activity exists, but only inside the trimmed trailing partial bucket:
   * the headline (a `windowTotal`-based figure) shows it while the chart's
   * usable points are all zero. Without this branch the chart fell into the
   * "recorded nothing" empty state beside a headline showing that very
   * spend. For a rate metric the bucket may carry weight but a zero value,
   * so a positive `trimmedWeight` counts too. Mirrors Overview's
   * `trimmedOnlyActive` panel.
   */
  const trimmedOnlyActive =
    series.trimmedPartialBucket &&
    (series.trimmedBucketValue !== 0 || (def.aggregate === 'mean' && trimmedWeight > 0));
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
  const moveFocusToChartSection = useCallback(() => {
    const node = chartSectionRef.current ? findNodeHandle(chartSectionRef.current) : null;
    const target = node ?? chartSectionRef.current;
    if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
  }, []);
  const wasSwitchingRef = useRef(switching);
  useEffect(() => {
    const wasSwitching = wasSwitchingRef.current;
    wasSwitchingRef.current = switching;
    const suppress = suppressGenericAnnounceRef.current;
    if (suppress) suppressGenericAnnounceRef.current = false;
    if (!wasSwitching && switching) {
      if (!suppress) announce('Showing previous window while the new range loads');
    } else if (wasSwitching && !switching) {
      // A failed switch settles back onto the retained frozen window: it is
      // still the previous window (its scope label says so), so announcing
      // "Now showing <new range>" would name a window that never arrived.
      if (!suppress && !seriesQuery.error)
        announce(`Now showing the ${displayedRange.label} trend`);
    }
  }, [switching, displayedRange.label, seriesQuery.error]);
  const firstMetricRef = useRef(true);
  useEffect(() => {
    if (firstMetricRef.current) {
      firstMetricRef.current = false;
      return;
    }
    if (suppressGenericAnnounceRef.current) {
      suppressGenericAnnounceRef.current = false;
      return;
    }
    announce(`${def.label}: ${headline}`);
  }, [metric]); // eslint-disable-line react-hooks/exhaustive-deps
  // Both chart remedies destroy themselves when pressed — "Show requests"
  // switches the metric and "View wider range" switches the range, and
  // either outcome unmounts the focused button, so SR focus falls to the
  // top of the screen. Pending-focus flags: set by the remedy, consumed
  // once its commit lands, moving focus to the chart section (iOS
  // `setAccessibilityFocus`; a no-op stub on Android) and announcing the
  // new state on every platform, per Sheet.tsx's split — mirroring the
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
    const option = RANGE_OPTIONS.find((o) => o.key === range);
    const label = option?.label ?? range;
    announce(`Showing ${label.charAt(0).toLowerCase()}${label.slice(1)}`);
  }, [range, moveFocusToChartSection]);
  const unit = bucketWord(displayedRange.granularity);
  // The peak *as displayed*: with the metric formatter, buckets differing
  // only below display precision (sub-cent spend printing identically) tie,
  // and the named day is the first bucket attaining the printed maximum.
  const peak = peakPoint(series, def.format);
  const peakTies = peak ? peakTieCount(series, def.format) : 0;
  // How the peak bucket is named in a caption. Hourly buckets carry the UTC
  // offset (`timeZoneName`): at a fall-back transition the same local hour
  // occurs twice, and an unqualified "1:00 AM" names whichever occurrence
  // the reader assumes. A tied peak names no bucket at all (see the caption
  // below) — only a unique displayed peak earns its date.
  const peakDateLabel = peak
    ? displayedRange.granularity === 'hour'
      ? formatTimestamp(new Date(peak.t), { timeZoneName: true })
      : displayedRange.granularity === 'week'
        ? `week of ${formatBucketLabel(new Date(peak.t), 'day')}`
        : formatBucketLabel(new Date(peak.t), displayedRange.granularity)
    : '';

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
    if (!series.hasValue)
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
    trimmedOnlyActive,
    trimmedWeight,
  ]);

  const openModelLockRef = useRef(0);
  const openModelByKey = useCallback(
    (key: string) => {
      // The "N more" bucket, the donut's folded "Other" slice and
      // OpenRouter's `unknown` are not model ids. Validated *before* the
      // latch (mirroring Overview): a no-op press — the donut's pressable
      // `unknown` legend row — must never arm the latch against a real
      // model press landing within the same 600ms.
      if (key === '__other__' || key === '__rest__' || !key.includes('/')) return;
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
          transitionMs={0}
          focused={isFocused ?? true}
          online={online}
        />
      ) : (
        <View style={styles.logoSpacer} />
      );
    },
    [providerIcons, isFocused, online]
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
        <SkeletonList rows={4} accessibilityLabel="Loading usage" />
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
        refreshTitle={undefined}
      >
        <ScreenTitle title="Usage" />
        {credentialError ? (
          <ErrorState
            error={credentialError}
            onRetry={() => void retryCredential()}
            busy={credentialBusy}
          />
        ) : (
          <SkeletonList rows={4} accessibilityLabel="Loading usage" />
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
          primaryAction={<Button label="Connect a key" block onPress={pushConnectManagement} />}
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
          body={`OpenRouter returned a partial result set for ${truncatedSections.join(', ')}. Every total on this screen excludes whatever was cut off, so they understate real usage.${range === '24h' ? '' : ' Shorten the range or split it to get a complete answer.'}`}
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
                  {...(Platform.OS === 'web' && !latencyUnavailable
                    ? ({ 'aria-hidden': true } as Record<string, unknown>)
                    : null)}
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
                    {trimmedWeight > 0 && series.trimmedPartialBucket
                      ? 'Request counts were reported only in the current partial period, so a weighted average cannot be computed from completed periods.'
                      : 'No request counts reported, so a weighted average cannot be computed.'}
                  </Text>
                ) : null}
              </>
            )}
            <PreviousWindowNote visible={previousWindow} />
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
                <SkeletonChart
                  height={190}
                  accessibilityLabel={`Loading ${def.label.toLowerCase()} over time`}
                />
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
                  title={`Current ${unit} to date shows ${def.label.toLowerCase()}`}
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
                  title={def.empty}
                  body={
                    nextWiderRange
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
                  accessibilityLabel={`${describeShape(series)}, ${trendWord(trendDirection(series))}, peak ${def.format(peak?.v ?? series.peak)}${peak && peakTies === 1 ? ` on ${peakDateLabel}` : ''}`}
                >
                  {[
                    describeShape(series),
                    trendWord(trendDirection(series)),
                    peak
                      ? `peak ${def.format(peak.v ?? series.peak)}${peakTies === 1 ? ` ${peakDateLabel}` : ''}`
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
                scope={modelQuery.isPlaceholderData ? 'Previous window' : undefined}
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
                    paused={modelQuery.fetchStatus === 'paused'}
                  />
                ) : (
                  <View style={styles.donutSkeleton}>
                    <SkeletonPulse
                      style={{ gap: theme.spacing.lg, alignItems: 'center' }}
                      accessibilityLabel="Loading spend split"
                    >
                      <Skeleton width={donutSize} height={donutSize} radius={theme.radius.lg} />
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
                    onRetry={
                      modelQuery.fetchStatus === 'paused'
                        ? undefined
                        : () => void modelQuery.refetch()
                    }
                    busy={modelQuery.isFetching}
                    paused={modelQuery.fetchStatus === 'paused'}
                  />
                ) : null
              ) : modelItems.length === 0 ? (
                <EmptyState
                  compact
                  title="No spend to split"
                  body="Once this account bills a request, the donut divides the spend by model."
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
                <View
                  style={styles.donut}
                  testID="usage-donut-box"
                  onLayout={(e) => {
                    const width = e.nativeEvent.layout.width;
                    if (width > 0) setDonutBoxWidth(width);
                  }}
                >
                  {/* Legend capped at 480 and centred (like the neighbouring
                      charts' measure); the ring scales with the measured
                      column — 168 on a phone, up to 248 on the widest
                      content — instead of shrinking to a quarter of it. */}
                  <View style={styles.donutBox}>
                    <DonutChart
                      items={modelItems}
                      colors={theme.series}
                      size={donutSize}
                      maxSlices={6}
                      centerLabel={modelQuery.data?.truncated ? 'partial total' : 'total'}
                      formatValue={formatMoney}
                      legend
                      onPressItem={openModelByKey}
                      accessibilityHint="Opens the model detail page"
                    />
                  </View>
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
                scope={modelQuery.isPlaceholderData ? 'Previous window' : undefined}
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
                scope={providerQuery.isPlaceholderData ? 'Previous window' : undefined}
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
                      paused={providerQuery.fetchStatus === 'paused'}
                    />
                  ) : (
                    <SkeletonBars rows={4} accessibilityLabel="Loading providers" />
                  )
                ) : providerQuery.data === undefined ? (
                  providerQuery.error ? (
                    <ErrorState
                      compact
                      error={toApiError(providerQuery.error)}
                      onRetry={
                        providerQuery.fetchStatus === 'paused'
                          ? undefined
                          : () => void providerQuery.refetch()
                      }
                      busy={providerQuery.isFetching}
                      paused={providerQuery.fetchStatus === 'paused'}
                    />
                  ) : null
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
                scope={keyQuery.isPlaceholderData ? 'Previous window' : undefined}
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
                    paused={keyQuery.fetchStatus === 'paused'}
                  />
                ) : (
                  <SkeletonBars rows={4} accessibilityLabel="Loading top keys" />
                )
              ) : keyQuery.data === undefined ? (
                keyQuery.error ? (
                  <ErrorState
                    compact
                    error={toApiError(keyQuery.error)}
                    onRetry={
                      keyQuery.fetchStatus === 'paused' ? undefined : () => void keyQuery.refetch()
                    }
                    busy={keyQuery.isFetching}
                    paused={keyQuery.fetchStatus === 'paused'}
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
          {(seriesQuery.data !== undefined || showingFrozenAfterFailure) &&
          !seriesSummary.isEmpty ? (
            <InsightCard summary={seriesSummary} busy={previousWindow} />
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
            : summary.costPerRequest === 0
              ? 'Free in this window.'
              : summary.costPerRequest < 0.005
                ? 'Each request costs a fraction of a cent. Token volume, not call count, is what the bill is made of.'
                : 'This is what one request costs on average across every model in the range.',
    },
    {
      label: 'Tokens per request',
      value: summary.tokensPerRequest === null ? '—' : formatTokens(summary.tokensPerRequest),
      // Same presence-first ordering: an incomplete token pair makes
      // `tokensPerRequest` `null` for the *tokens* reason, whatever the
      // request count did.
      reading: !summary.hasTokens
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
      {/* No PreviousWindowNote here: idle it renders its permanent empty
          footnote slot, leaving a dead gap under the heading on every
          visit. The scope swap carries the state instead, as every other
          headed section does. */}
      <SectionHeader title="Per-request shape" scope={busy ? 'Previous window' : undefined} />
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
  donutBox: { width: '100%', maxWidth: 480, alignItems: 'center' },
  donutSkeleton: { alignItems: 'center' },
  insightHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
});
