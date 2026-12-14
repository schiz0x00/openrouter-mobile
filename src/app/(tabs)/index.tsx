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
  // Server-reported total, matching `OVERVIEW_STAT_METRICS`: a
  // tokens_total-only account can only populate the model-breakdown token
  // figures if the ranking read requests the column through the real wire.
  METRICS.tokensTotal,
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
      {/*
        No fake title pulse: the caller renders the real `ScreenTitle`
        ("Overview") above this skeleton, so a second title-shaped block
        would show two title rows — and, worse, the pulse group's label is
        not a heading, so heading navigation needs the real title present.
      */}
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

/**
 * The 90D range's own label, sentence-cased ("last 93 days"). The label is
 * dynamic — `buildTimeRange('90d')` floors to a whole-week grid, so the span
 * is 90–97 days by weekday anchor and time of day — and the empty-window remedy and its
 * announcement must name the span the switch actually opens, not a frozen
 * "90 days" that disagrees with the freshness line on the same screen.
 * Derived from the current bucket start — the same anchor the screen's own
 * 90d range is built from (`useNowBucket`) — never from the unbucketed
 * wall clock (which rounds the span up a day after midday UTC while the
 * bucketed window does not) and never from the displayed `timeRange.label`:
 * mid-switch that label is still the frozen previous window's.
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
  spokenLabel: `${option.shortLabel} — ${option.label}`,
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

/**
 * The last settled `{rows, window}` pair for the Top-models ranking — the
 * hero's `frozenOverview` pattern (and Usage's `useFrozenRowsPair`) carried
 * over to rows. Placeholder data is only served while the new read is
 * pending, so a failed switch (or a failed bucket roll) dropped
 * `modelsQuery.data` to undefined and collapsed the section to an
 * ErrorState even though the previous window was on screen a moment
 * earlier; rendering the frozen rows under "Previous window" keeps the
 * section describing the window it retained. Freezing is gated by the
 * caller on settled, non-placeholder data *and* on the hero not itself
 * being on the previous window: while the hero is frozen/switching, a
 * ranking that settles on the new window early must not overwrite the
 * pair — its new rows are held (the caller keeps rendering the pair) until
 * the hero lands, so the screen never shows two windows at once
 * unlabelled. An epoch/tier change discards the pair, never rendering one
 * credential's rows under another (render-phase adjustment, like
 * `frozenOverview`).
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
 * true→false flip from re-rendering the whole 2,500-line screen body
 * twice on each AppState return — the moment the refetch burst lands.
 * The branch keeps its own probe `refreshDisabledUntil`: its handler
 * re-reads nothing else, so the single-task deadline is exact here.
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
  // App-foreground signal for the secondary latch below: backgrounding the
  // app on this same tab never flips nav focus, yet `useRefetchOnTabReturn`
  // fires its hero refetch on the foreground edge — so the latch must re-arm
  // on the full focused && app-active edge, not the nav-focus edge alone.
  const appActive = useIsAppActive();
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
  // The hero settle stamp the latch is armed against: the latch releases
  // only when the hero settles *again* past this stamp (a success stamps
  // `dataUpdatedAt`, a failure `errorUpdatedAt`). A boolean "settled" latch
  // cannot re-arm, because the previous window's success stays `isSuccess`
  // forever — the stamp is what makes a re-arm wait for a genuinely new
  // settle instead of releasing in the same render it was reset.
  const [latchHeroStamp, setLatchHeroStamp] = useState(0);
  const heroLatchStamp = Math.max(
    overviewQuery.dataUpdatedAt || 0,
    overviewQuery.errorUpdatedAt || 0
  );
  // Render-phase adjustment (the Usage latch / frozenOverview pattern): a
  // new episode re-arms the latch before the commit that would otherwise
  // enable the secondary reads on the new epoch's query keys.
  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setSecondaryReady(false);
    setLatchHeroStamp(0);
  }
  if (!secondaryReady && heroLatchStamp > latchHeroStamp) setSecondaryReady(true);
  // Re-arm on a return whose hero data is older than the analytics
  // staleTime — the same burst the latch exists to prevent at launch recurs
  // on every return otherwise: `useRefetchOnTabReturn` refires the hero and
  // every already-enabled secondary read in one commit. The edge is the
  // full foreground triple (`isFocused && appActive`), not nav focus alone:
  // backgrounding and foregrounding on this same tab never flips
  // `useIsFocused`, yet the refetch fires on that foreground edge too, so a
  // focus-only latch stayed released through exactly the resume burst it
  // exists to prevent. Render-phase, like the episode reset above, so the
  // secondary queries are disabled *in the return commit itself* and their
  // tab-return refetch sees `enabled: false`. A quick return with fresh
  // hero data keeps the latch armed — nothing is stale, so nothing bursts.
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
  // secondary latch (which itself requires connected + capability + warmth):
  // a regular key never renders Top models, so fetching the provider list
  // for it spends radio and JS for logos that cannot appear — and even for
  // a management key the full, zod-parsed public list must not join the
  // cold-start hero burst, since no logo can render until the ranking read
  // the latch releases has settled anyway.
  // One observer for the map and its success stamp (`retryKey`, forwarded
  // to the logos below: a successful refetch returning the same URLs must
  // still re-enable URIs that transiently failed). Two separate
  // subscriptions (`useProviderIcons` + `useProviderIconsUpdatedAt`) each
  // carried their own tab-return edge and called `refetch()` in the same
  // flush, racing cancel/restart — the single-observer WithMeta hook is
  // the models/detail precedent.
  const { icons: providerIcons, dataUpdatedAt: providerIconsUpdatedAt } =
    useProviderIconsWithMeta(secondaryAnalyticsEnabled);

  const queryClient = useQueryClient();
  // Which external destination last failed to open (mirrors
  // ManagementGate): `openExternal` resolves `false` on every failure
  // shape, and a remedy row that silently does nothing is a dead end on
  // a primary recovery action. The destination string selects the Notice
  // rendered beside the row that was tapped.
  // `openExternal` resolves `false` on every failure shape (no browser
  // handles the URL, a restricted work profile, a refused web popup).
  // A remedy row that discards that answer does literally nothing while
  // its hint promises a browser — so, mirroring ManagementGate, a failed
  // open raises a visible Notice naming the address to type instead.
  // These callbacks are hooks, so they live up here with the other hooks
  // — after the disconnected/checking early returns would flip the hook
  // count whenever a branch change crosses them.
  //
  // The shared single-flight hook (`lib/external`, ManagementGate/
  // Workspaces precedent) owns the pending ref + settlement token so the
  // guard cannot drift between copies: a double-tap cannot stack browser
  // intents, and only the latest press may settle the failure Notice.
  //
  // The Notice alone is not the whole failure feedback on native: its
  // `alert` role is inert there, and a Notice mounting with this failure
  // already present is seeded with its mount text, so it never speaks
  // the arrival. So `onFailure` announces the sentence on native —
  // gated off web, where the alert region already speaks the mount.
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

  // No screen-wide pull deadline on the main branches: `onRefresh` above
  // already gates every read per query (including the credential probe's
  // own wait), so a max-across-reads deadline at the `Screen` would
  // disable the whole pull — silently, with no spinner — for minutes
  // because one opportunistic read is in its Retry-After window, a gate
  // strictly more restrictive than the handler it protects. The handler's
  // per-query gate is the correctness layer here; the single-task
  // checking branch (`CredentialCheckingGate`) keeps its own deadline
  // because its handler re-reads nothing else.

  /** Refetch one read unless its own Retry-After wait is still running. */
  const refetchUnlessWaiting = useCallback(
    (query: { error: unknown; refetch: () => Promise<unknown> }) => {
      if (!retryAfterWaiting(query.error)) void query.refetch();
    },
    []
  );

  // Busy state for an explicit retry from the checking gate below. The
  // store's `isRevalidating` only covers a probe against an *already
  // connected* credential; a first check never sets it, so keying the retry
  // button off it alone left the button enabled with no progress while the
  // probe ran. The error is retained during the probe, so busy cannot ride
  // on error-clearing — it is this local latch (plus the checking-gate
  // leaf's own `isRevalidating` subscription and `refreshBusy`) or nothing.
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

  // The server omits a metric it has no data for, so rows can carry requests
  // and tokens with no spend column at all (`series.hasValue` false). That is
  // "not reported", never a measured $0: every spend-as-zero claim below —
  // the free-spend panel, the cost-per-request figure and its delta — is
  // gated on this, exactly as Usage gates on `metricUnavailable`.
  const spendUnavailable =
    series !== null && !series.hasValue && (displayedOverviewData?.adaptedRows.length ?? 0) > 0;

  const displayedAdaptedRows = displayedOverviewData?.adaptedRows ?? [];
  /** Any row reported a completion-token column (a measured 0 counts). */
  const completionReportedOnScreen = displayedAdaptedRows.some(
    (row) => (readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens')) !== null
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
  // Additive spend is never null (an empty bucket is a true 0); `?? 0` keeps
  // the chart's `readonly number[]` contract now that `v` is `number | null`.
  const chartValues = useMemo(
    () => series?.points.map((point) => point.v ?? 0) ?? EMPTY_NUMBERS,
    [series]
  );

  // The chart caption facts, computed once per series instead of per
  // render: the peak scan, the displayed-tie count and the shape/trend
  // reads all walk every point, and both the chart's accessibility label
  // and the visible caption below read them — recomputing on every parent
  // render (any tab flip or range-store change above) repeated that work
  // for identical strings. Keyed on `[series, formatMoney]` exactly: the
  // tie count is a *displayed* tie (sub-cent buckets printing alike tie),
  // so the money formatter is an input, not a constant. A tied peak must
  // not be captioned "peak … on <one date>" — singling out one tied
  // bucket's day would name a busiest day the displayed figures do not
  // support, so consumers suppress the date whenever `tieCount > 1`.
  const chartCaption = useMemo(() => {
    // One `peakInfo` pass for both the peak point and its displayed-tie
    // count (Usage's pattern): the old `peakPoint` + `peakTieCount` pairing
    // walked every bucket twice, formatting each one twice besides.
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
  // No reportable token total (incomplete halves and no server-reported
  // total) folds to a partial sum, so the delta suppresses exactly as the
  // Tokens tile itself dashes when `totalTokens` is null.
  const previousTokensForDelta = previousStatsForDelta?.totalTokens ?? null;

  // Requests happened and every one was free: the honest zero-spend state.
  // The money figures demote and tokens take the chart's display slot.
  // Gated on `summarizeRows`' per-row `spendFree` in the library — every
  // row reported credit spend of exactly 0 and, when any row reported a
  // BYOK column, BYOK spend of exactly 0 too, so a net-zero refund window
  // (+$5/−$5) never headlines as free and a BYOK-only window ($0 credit
  // beside positive BYOK traffic) is not free either. The BYOK limb
  // engages because `OVERVIEW_STAT_METRICS` now requests `byok_usage`;
  // before that metric rode along, this screen's "free" copy described
  // credit spend only, by data availability rather than by claim.
  const spendFreeStats = stats?.spendFree ? stats : null;

  // The previous-period read failed with nothing cached: the deltas simply
  // vanish, pixel-identical to a genuinely empty previous window. Its
  // PartialNotice mounts with that failure already present, and the query
  // is excluded from `staleFailure` (no data), so no FreshnessNote flip
  // covers it either. The notice therefore carries `announceOnMount`: the
  // conditionally-mounted notice's mount IS the failure arriving, so its
  // mount label speaks on native (web keeps the notice's alert role),
  // still gated on focus + app-active without advancing its ref while
  // inactive — a failure landing blurred speaks once on return.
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
  // Top models freeze with the hero (see `useFrozenRowsPair` above): the
  // hero's switching/retained state is the gate, so a ranking that settles
  // on the new window while the hero still shows the previous one keeps
  // rendering its frozen pair until the hero lands — the freshness suffix
  // (the displayed window's label) and every section then describe one
  // window — and a ranking whose own switch fails renders its retained
  // rows under "Previous window" instead of an ErrorState.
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
  // A ranking whose first-ever settle lands on the new window while the
  // hero is still on the previous one never froze a pair (`canFreeze` was
  // gated off throughout), so it would render new-window rows under a
  // previous-window hero with no scope label — one screen, two windows.
  // Held in its skeleton while the hero is merely placeholder-pending;
  // after a *failed* switch the new rows are valid data, so they render
  // with the requested window named in the scope instead. Offline is the
  // same exception (Usage's `heroPausedOffline`): a hero read paused
  // mid-switch never settles while paused, so holding the settled rows
  // would pulse the skeleton forever until reconnect.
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
        // At a zero grand total every cost ties, so the tie-break is what
        // decides the order: rank by tokens and say so, rather than by
        // insertion order while claiming to be ranked by spend.
        tieBreak: 'tokens',
      }),
    [displayedModelsRows]
  );

  /**
   * Whether the server reported spend at all for this ranking. `buildRanked`
   * folds an absent spend column to 0 (`readNumberOrZero`), which makes
   * "not reported" indistinguishable from a measured zero in the values
   * alone — so, like the chart's `series.hasValue` gate, reported-ness is
   * read from the source rows: some row carried the spend column.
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
      if (item.key === '__other__') {
        // `collapseRanked` zeroes the folded token sum when any folded item
        // lacks a complete prompt+completion pair, so a half-reported tail
        // must not print a confident "0 tok" — asserting zero tokens for
        // models that demonstrably consumed some. `tokens > 0` implies the
        // pair was complete (a genuine measured 0 loses only a meaningless
        // "0 tok"); fall back to the share percent when there is one.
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

  // The summary's reportable total (its saturated halves sum, else a
  // server-reported `tokens_total`): null when no total exists, so the tile
  // dashes (`formatTokens(null)`) and the tokens delta suppresses via its
  // `totalTokens !== null` gate, instead of printing a half-reported sum or
  // re-summing the halves here past saturation.
  const totalTokens = stats?.totalTokens ?? null;

  // A delta is only meaningful against the settled, window- and epoch-tagged
  // previous pair above (`previousCoherent`). Placeholder equality alone
  // breaks on a rapid double range switch (B-current vs A-previous both
  // serving placeholder), so it no longer gates anything.
  const deltaPairCoherent = previousCoherent;
  // Volume deltas are neutral facts (tone="neutral" at the Stat); semantic
  // colour is reserved for cost per request, the one delta with a worth.
  const requestsDelta = deltaForStat(
    deltaPairCoherent &&
      stats &&
      stats.requestsReported &&
      previousStatsForDelta &&
      previousStatsForDelta.requestsReported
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
  // section and announcing the new state on every platform, per Sheet.tsx's
  // split: iOS `setAccessibilityFocus`, Android a `focus`
  // accessibility event via `sendAccessibilityEvent` (`setAccessibilityFocus`
  // is an empty stub there; the event dispatch is best-effort and
  // unverified on TalkBack, so the announcement below stays the fallback
  // either way), web a DOM focus.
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

  // Range switches keep the previous window on screen. A container `busy`
  // state is dropped by AT (Android maps only selected/disabled/checked; a
  // non-accessible iOS View surfaces nothing), so announce the transition
  // outright, once per flip (models-search pattern).
  const wasSwitchingRef = useRef(overviewQuery.isPlaceholderData);
  const prevDisplayedLabelRef = useRef(timeRange.label);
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
    wasSwitchingRef.current = overviewQuery.isPlaceholderData;
    const labelChanged = prevDisplayedLabelRef.current !== timeRange.label;
    prevDisplayedLabelRef.current = timeRange.label;
    const rangeChanged = lastSettledRangeRef.current !== range;
    // The empty-window remedy already announced this switch (and moved
    // focus); a generic announce on top would say the same thing twice.
    // Consume the suppression before either announce below — but a
    // successful settle still records the range, or the next bucket roll
    // would read as a range change against the stale key.
    const suppress = suppressGenericAnnounceRef.current;
    if (suppress) suppressGenericAnnounceRef.current = false;
    if (!wasSwitching && overviewQuery.isPlaceholderData) {
      if (!suppress && rangeChanged) {
        announce('Showing previous window while the new range loads');
      }
    } else if (labelChanged && !wasSwitching && !overviewQuery.isPlaceholderData) {
      // A range switch served straight from fresh cache: `isPlaceholderData`
      // never flipped, so neither branch above fires even though the
      // displayed window (and every figure) changed — back-and-forth
      // toggling within `gcTime` is the most common exploration pattern and
      // was completely silent. Announce the settled trend directly. Error
      // settles are excluded (the retained-window notice carries those),
      // as is first mount (`prevDisplayedLabelRef` starts at the first
      // label, so `labelChanged` is false there).
      if (!suppress && rangeChanged && !overviewQuery.error) {
        announce(`Now showing the ${timeRange.label} trend`);
      }
      if (rangeChanged && !overviewQuery.error) lastSettledRangeRef.current = range;
    } else if (wasSwitching && !overviewQuery.isPlaceholderData) {
      // A failed switch settles back onto the retained frozen window: it
      // is still the previous window (its scope label says so), so
      // announcing "Now showing <new range>" would name a window that
      // never arrived — and the settled key is not recorded, so the
      // eventual successful retry still announces.
      if (overviewQuery.error) return;
      if (!suppress && rangeChanged) {
        // Name only the settled trend: Top models can still be serving the
        // previous window as placeholder data under its own scope swap, so
        // claiming the whole screen now shows the new range would be false
        // for that section (mirrors Usage).
        announce(`Now showing the ${timeRange.label} trend`);
      }
      if (rangeChanged) lastSettledRangeRef.current = range;
    }
  }, [isFocused, overviewQuery.isPlaceholderData, overviewQuery.error, timeRange.label, range]);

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
   * One extension: the hero with a retained frozen window counts as
   * data-present — a failed range switch leaves `overviewQuery.data`
   * undefined while the previous window is still on screen, and excluding
   * it silenced that failure entirely (no freshness flip, no notice).
   * The same extension covers a breakdown displaying its frozen pair:
   * when Top models' own switch fails it keeps rendering previous-window
   * rows, and excluding it left the freshness line stamping the hero's
   * fresh success ("just now") over those rows with no notice anywhere.
   *
   * The newest failure wins, so a transport failure anywhere in the batch
   * reports as offline rather than as a generic refresh failure. The failed
   * query itself is kept, not just its error: the freshness line must stamp
   * *that* query's data, not a sibling's newer success.
   */
  const staleFailure = useMemo(() => {
    const failed = [previousQuery, keyQuery, creditsQuery, overviewQuery, modelsQuery]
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
      // A retained frozen ranking keeps its own settle stamp: after a
      // failed switch the models query's new key has never succeeded, and
      // the rows on screen are the previous window's (Usage's frozen-pairs
      // precedent).
      modelsShowFrozen && frozenModels ? frozenModels.updatedAt : 0,
    ].filter((value): value is number => typeof value === 'number' && value > 0);
    const latest = stamps.length > 0 ? Math.max(...stamps) : null;
    // While a refresh failure is being shown, the line stamps the *failed*
    // query's last success — the chart read 26 minutes ago must not read
    // "just now" because the models read succeeded in between. (A failed
    // switch's hero has no success stamp on the new key, so this falls
    // through to the frozen window's stamp below.)
    const failedStamp = staleFailure?.dataUpdatedAt ?? 0;
    if (staleError && failedStamp > 0) return failedStamp;
    // A failed breakdown switch stamps its frozen pair's own read — the
    // new key never succeeded (no stamp of its own), and the hero's fresh
    // success stamp above must not re-date the previous-window rows.
    if (
      staleError &&
      modelsFrozenFailed &&
      frozenModels &&
      staleFailure?.errorUpdatedAt === modelsQuery.errorUpdatedAt
    ) {
      return frozenModels.updatedAt;
    }
    // While the retained previous window is displayed (switch in flight or
    // switch failed), the line stamps that window's own read: a sibling
    // succeeding on the new window must not re-date the old one.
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
    modelsShowFrozen,
    frozenModels,
    staleError,
    staleFailure,
    displayedFrozenOverview,
    modelsFrozenFailed,
    modelsQuery.errorUpdatedAt,
  ]);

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
  // A retained frozen window blocks the wipe (Usage's guard, ported):
  // after a failed switch the new-window reads sit errored with no data
  // while the previous window is still on screen.
  const totalFailure =
    connected &&
    !displayedFrozenOverview &&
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
      // The shared strict rule (`isPressableModelItem`): folded keys,
      // `unknown`, slash-less keys and unsafe ids stay inert — an id
      // carrying a lone surrogate (or `%`, `?`, `#`, `..`, spaces) makes
      // Expo Router's `encodeURIComponent` throw synchronously in this
      // handler — an uncaught crash on every tap — and lesser invalid ids
      // would land on the detail screen's invalid-id dead end behind a
      // chevron. The row predicate below is the same exported function, so
      // pressable state can never drift from this guard.
      if (!isPressableModelItem(item)) return;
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

  const isModelPressable = useCallback((item: RankedItem) => isPressableModelItem(item), []);

  // Deps are the icon map and its success stamp ONLY. Focus/online are
  // deliberately not passed (Usage's `modelLeading` precedent): both flip
  // on every tab switch / connectivity flap, and a fresh callback identity
  // each time defeats `RankedBars`' row memos (`leading` is compared by
  // identity), re-rendering every row mid-transition. Omitting both props
  // lets `VendorLogo` resolve the signals at the leaf, so only the logo
  // subtrees re-render on a flip. The stamp rides as `retryKey`: a
  // successful provider-icons refetch re-enables URIs that transiently
  // failed even when the candidate URLs are unchanged.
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
    // The shared NoKeyState card (Usage/Keys/Settings precedent): the same
    // left-aligned bordered card on every tab, instead of a bespoke centred
    // EmptyState whose 48pt top+bottom padding floated three buttons under
    // a ~68pt void. The clipboard retry and "Browse models first" compose
    // into the one secondary slot as a gap View when both are present.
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

  // A stored key that has not been checked yet. Nothing on this screen may be
  // shown before the tier is known, because every section below is gated on it.
  if (!connected) {
    if (credentialError) {
      // Retry is the credential probe itself (`verify()`), not the whole
      // refresh batch. Busy rides the local retry latch plus the leaf's
      // own `isRevalidating` subscription and `refreshBusy`: the error is
      // retained while the probe runs, so error-clearing must not be what
      // re-enters pending/skeleton.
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
  // Net-zero activity: charges and refunds cancelled per bucket, so every
  // plotted bucket is zero while requests really happened (`stats` beside
  // this panel shows them). "Nothing was billed" would contradict that —
  // reserve it for zero-activity windows; this one is *net* zero. Gated on
  // reported spend (`hasValue`) so unreported spend keeps its own panel.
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
  // A retained frozen ranking counts as settled: after a failed switch its
  // rows are on screen under "Previous window" even though the new key has
  // no data — the section must render those rows, not its ErrorState.
  const modelsSettled =
    modelsQuery.data !== undefined || (modelsShowFrozen && frozenModels !== null);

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

  // A failed range switch (or bucket roll) retains the frozen previous
  // window — and must *say so*: sighted users see the new range selected in
  // the Segmented with no failure anywhere, and until now this was the only
  // signal. One inline notice in the chart section, retrying the hero read.
  // No explicit `announce()` here: `staleError` now treats the frozen-
  // present hero as data-present, so the FreshnessNote's refresh-failed
  // flip carries the screen-reader announcement — announcing in both places
  // would speak the failure twice.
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

  // Top models' own failed switch, with the hero already on the new
  // window: the frozen rows stay under "Previous window", but until now
  // nothing said the switch failed — no notice, no retry, freshness
  // stamped by the hero's fresh success. Suppressed when the hero's own
  // failure notice is already on screen (one failure, one notice).
  const modelsFailureNotice =
    modelsFrozenFailed && !frozenSwitchFailed ? (
      <PartialNotice
        failedCount={1}
        phrase={`Couldn't load ${requestedTimeRange.label} — showing the previous window`}
        retryAccessibilityLabel="Retry loading the top models for the requested window"
        onRetry={() => refetchUnlessWaiting(modelsQuery)}
        busy={modelsQuery.isFetching}
        paused={modelsQuery.fetchStatus === 'paused'}
        // `modelsFrozenFailed` rides `staleFailure`, so the FreshnessNote
        // flip already announces this failure politely; the notice's own
        // assertive alert role would speak it a second time on web
        // (Usage breakdown / hero-notice precedent).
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
    // A retained Top-models ranking (or previous-period read) blocks the
    // wipe too: hero/credits//key can each fail first-load with no data
    // while the latch-released ranking succeeded and renders. Replacing
    // the screen with one offline ErrorState discarded that ranking —
    // asymmetric with `totalFailure` below, whose failureSet includes
    // both reads (Usage's `!anySectionData`, mirrored here).
    modelsQuery.data === undefined &&
    previousQuery.data === undefined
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
                announceOnMount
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
                announceOnMount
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
              announceOnMount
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
              announceOnMount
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
              caption="All-time spend on this key — not your account balance"
            />
          </View>
        )}
      </Section>

      {/* ------------------------------------------------- spend over time */}
      {canAnalytics ? (
        analyticsAllEmpty ? (
          <Section>
            <View style={{ gap: theme.spacing.md }}>
              <SectionHeader
                title="Spend over time"
                scope={displayedFrozenOverview ? 'Previous window' : undefined}
                titleRef={chartSectionRef}
              />
              {frozenFailureNotice}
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
              {frozenFailureNotice}
              {!overviewSettled ? (
                overviewQuery.isPending ? (
                  isOfflinePending(overviewQuery.isPending, overviewQuery.fetchStatus, online) ? (
                    <ErrorState
                      compact
                      announceOnMount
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
                    announceOnMount
                    style={STATE}
                    error={toApiError(overviewQuery.error)}
                    onRetry={
                      overviewQuery.fetchStatus === 'paused'
                        ? undefined
                        : () => {
                            refetchUnlessWaiting(overviewQuery);
                            refetchUnlessWaiting(previousQuery);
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
                    {/* Gated on `totalTokens !== null` like the Tokens tile
                        below: a window with no reportable total (incomplete
                        halves, no server total) must not print a partial sum
                        as the confident display total. Unreported dashes
                        (`formatTokens(null)`) and says so in its label. */}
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
                  <Surface level="base" padding={theme.spacing.lg}>
                    <EmptyState
                      compact
                      icon="usage"
                      style={STATE}
                      title="No net spend in this window"
                      body="Charges and refunds cancelled out in this window."
                      action={showLast90DaysAction}
                    />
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
                      shape,
                      `~${formatMoney(dailyMean(series, timeRange))}/day`,
                      // The a11y label already announced the peak day and
                      // the trend; sighted readers get the same salient
                      // facts here (Usage's caption grammar), instead of
                      // only discovering the spike by scrubbing to a
                      // handle parked on it.
                      peak
                        ? `peak ${formatMoney(peak.v ?? series.peak)}${peakTies > 1 ? '' : ` ${series.granularity === 'week' ? 'in' : 'on'} ${peakLabel}`}`
                        : null,
                      trendWord(trend),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  {/* No range micro line here (Usage parity): the TickAxis
                      already labels the first/last buckets and the freshness
                      suffix states the window — restating it a third time
                      made this footer up to four lines of small text. */}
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
      {/* Offline-pending is excluded from the gate itself, not just the
          body: the chart section owns that ErrorState, and a header over
          a null body stranded "This period" on screen for the whole
          offline period. */}
      {canAnalytics &&
      !analyticsAllEmpty &&
      (overviewSettled || overviewQuery.isPending) &&
      !isOfflinePending(overviewQuery.isPending, overviewQuery.fetchStatus, online) ? (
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
                      {stats.reasoningShare !== null ? (
                        <Stat
                          label="Reasoning share"
                          reserveDeltaSlot
                          reserveLabelLines
                          reserveValueLines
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
                          reserveValueLines
                          reserveDetailSlot
                          value="—"
                          // `reasoningShare` is null for three different causes
                          // (mirrors Usage's InsightCard): completion tokens
                          // exist but reasoning was not reported; a reported
                          // completion column measured zero; or the completion
                          // column was never reported at all (prompt-only rows)
                          // — where a 0 sum is missing data, not measured
                          // absence, and must not claim "no output tokens".
                          detail={
                            stats.completionTokens > 0
                              ? 'Reasoning not reported'
                              : completionReportedOnScreen
                                ? 'No output tokens'
                                : 'Output tokens not reported'
                          }
                          style={styles.cell}
                        />
                      )}
                    </View>
                    {displayedOverviewData?.truncated ? <TruncationNote /> : null}
                  </Surface>
                )}
              </>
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
              announceOnMount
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
              announceOnMount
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
                {/* The meter below carries the "no spend cap" statement on
                    its own; a warning chip repeating it (plus an icon line)
                    stated the same fact three times. The sentence here is
                    the consequence, not a second statement of the cap. */}
                <Text variant="caption" tone="secondary">
                  {keyUsage.isFreeTier
                    ? "A runaway loop burns through today's free allowance instead of your credits."
                    : 'A runaway loop bills the account until you notice.'}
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
                {/* When the meter below renders, this spread is hidden from
                    AT and its count folds into the meter's label — one
                    stop for one fact, not label + count + progressbar.
                    When remaining is unreported no meter renders, so the
                    spread stays the only stop carrying the limit figure. */}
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
                  // No visible caption: a meter caption would print the
                  // label twice. The meter's label carries the remaining
                  // count the (AT-hidden) spread shows sighted readers.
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
                <Stat
                  label="Today"
                  detail="UTC day"
                  value={formatMoney(keyUsage.daily)}
                  align="left"
                  reserveLabelLines
                  reserveValueLines
                  reserveDetailSlot
                  style={styles.keyStat}
                />
                <Stat
                  label="This week"
                  detail="UTC week"
                  value={formatMoney(keyUsage.weekly)}
                  align="left"
                  reserveLabelLines
                  reserveValueLines
                  reserveDetailSlot
                  style={styles.keyStat}
                />
                <Stat
                  label="This month"
                  detail="UTC month"
                  value={formatMoney(keyUsage.monthly)}
                  align="left"
                  reserveLabelLines
                  reserveValueLines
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
                  <ErrorState
                    compact
                    announceOnMount
                    style={STATE}
                    error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                    onRetry={
                      modelsQuery.fetchStatus === 'paused'
                        ? undefined
                        : () => {
                            refetchUnlessWaiting(overviewQuery);
                            refetchUnlessWaiting(previousQuery);
                            refetchUnlessWaiting(modelsQuery);
                          }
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
                  announceOnMount
                  style={STATE}
                  error={toApiError(modelsQuery.error)}
                  // Retry re-reads every analytics query, not only the
                  // ranking: the three reads share one window, and a
                  // ranking-only retry would leave the hero and the deltas
                  // failed beside a refreshed Top models (the chart
                  // section's retry does the same for its pair).
                  onRetry={
                    modelsQuery.fetchStatus === 'paused'
                      ? undefined
                      : () => {
                          refetchUnlessWaiting(overviewQuery);
                          refetchUnlessWaiting(previousQuery);
                          refetchUnlessWaiting(modelsQuery);
                        }
                  }
                  paused={modelsQuery.fetchStatus === 'paused'}
                  busy={modelsQuery.isFetching}
                />
              ) : null
            ) : modelsHeldForHeroWindow ? (
              // The ranking settled on the new window while the hero is
              // still placeholder-pending on the previous one (no frozen
              // pair exists to hold): keep the section in its skeleton
              // until the hero lands, rather than mixing two windows
              // under one unlabelled header.
              <SkeletonBars rows={3} accessibilityLabel="Loading top models" />
            ) : topModelsRaw.length === 0 ? (
              <Surface level="base" padding={theme.spacing.lg}>
                <EmptyState
                  compact
                  icon="usage"
                  style={STATE}
                  title="No models recorded in this window"
                  body="No spend or requests were recorded for any model in this window."
                />
              </Surface>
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
                  isItemPressable={isModelPressable}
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
  // House press language (ListRow/Button/Chip): a selection haptic on the
  // accepted press, on both the tap path and the web Enter path below
  // (the haptics wrapper is a native no-op on web).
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
            // Web keyboard activation, mirroring InlineLink: RNW renders a
            // role="link" Pressable as an anchor whose keyup activation is
            // suppressed, so Enter-on-keydown is exactly-once (key repeat
            // ignored). Native keeps the plain tap target — this row has
            // no disabled state to gate on.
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
          minHeight: MIN_TOUCH_TARGET,
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
          borderRadius: theme.radius.md,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: theme.spacing.xs,
          // Sunken ground presses/hover to the further-stepped
          // `surfacePressedSunken`: `surfacePressed` is ~1.04:1 against
          // `surfaceSunken` in light theme, so the tap showed no change.
          backgroundColor:
            pressed || hovered ? theme.colors.surfacePressedSunken : theme.colors.surfaceSunken,
        },
      ]}
    >
      {/* No line cap: at large Dynamic Type the URL label needs three
          lines at this width, and capping at two ellipsised the very
          destination the row exists to name. The row's `minHeight` grows. */}
      <Text variant="captionStrong" tone="accent" style={styles.remedyText}>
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
  spreadText: { flexShrink: 1, minWidth: 0, marginEnd: 12 },
  // The figure end of a spread row never shrinks: Yoga's default
  // `flexShrink: 0` on both children overflowed instead of wrapping the
  // label at large Dynamic Type.
  spreadValue: { flexShrink: 0 },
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
