/**
 * Activity — the honest "request history" screen.
 *
 * There is no request-log screen, and the reason is worth stating in the UI
 * rather than hiding behind a design. The OpenRouter API has **no list endpoint
 * for generations anywhere**: `GET /api/v1/generation?id=` takes exactly one id
 * and returns exactly one record. There is no cursor, no offset, no `list` mode,
 * no `session_id` filter. The 97 paths in the spec were enumerated; `/logs`,
 * `/generations` and `/sessions` do not exist.
 *
 * So this screen is two things, and it never pretends to be a third:
 *
 *   1. **The 30-day rollup** — `GET /activity`, one row per (day x model x
 *      endpoint), over the last 30 *completed* UTC days. Today is never in it.
 *      This is an aggregate, and every number on this screen is labelled as one.
 *      It leads the screen when the credential can read it (Management key):
 *      it is the part that answers without the user supplying anything. For a
 *      regular key the rollup is behind the Management gate, so the lookup —
 *      the one thing that credential can do here — leads instead.
 *   2. **A generation lookup** — the only per-request view the API supports. You
 *      supply a `gen-…` id and the app fetches the authoritative record before
 *      navigating, so a bad id produces a real error here rather than an
 *      error screen three taps away.
 *
 * The no-list-endpoint caveat is stated exactly twice screen-wide — the banner
 * under the top edge and the method footer at the bottom. It used to be stated
 * four times (banner, lookup card, stats paragraph, footer), and by the fourth
 * statement the reader had stopped reading, including the footer — the one
 * statement that carries new information (which endpoints, nothing cached).
 * The lookup card and the stats paragraph therefore explain their own subject
 * without re-litigating the API's shape.
 */

import * as Clipboard from 'expo-clipboard';
import { Link, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';

import { RankedBars } from '../components/charts';
import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
  Button,
  Disclosure,
  EmptyState,
  ErrorState,
  isOfflinePending,
  IconButton,
  ListRow,
  MoneyDisplay,
  PartialNotice,
  Screen,
  Section,
  SectionHeader,
  SkeletonList,
  SkeletonStats,
  Stat,
  Surface,
  Text,
  TextField,
} from '../components/ui';
import { Icon } from '../components/ui/Icon';
import { ApiError, toApiError } from '../lib/api/errors';
import type { ActivityItem } from '../lib/api/schemas';
import type { RankedItem } from '../lib/analytics/series';
import { summarizeActivity } from '../lib/analytics/summary';
import { formatDayLabel, formatLastUpdated } from '../lib/format/dates';
import { formatInteger, formatMoney, formatPercent, formatTokens } from '../lib/format/numbers';
import { useActivity, useGeneration } from '../hooks/queries';
import { useIsOnline } from '../hooks/useTabWarm';
import { LOGS_URL as LOGS } from '../lib/api/capabilities';
import {
  useCan,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../state/credential';
import { useTheme } from '../theme/ThemeProvider';

const LOGS_URL = LOGS;

/* ---------------------------------------------------------------- screen -- */

export default function ActivityScreen() {
  const router = useRouter();

  const connected = useIsConnected();
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const tier = useCredentialTier();
  const canReadGeneration = useCan('generation.detail');
  const canReadActivity = useCan('activity.rollup');

  // The rollup query lives here, not in `RollupSection`, because the root
  // `Screen`'s pull-to-refresh has to name it: `onRefresh` and `refreshTitle`
  // are the query's `refetch` and `dataUpdatedAt`. Down in the section it was
  // unreachable from the screen edge, so the rollup — the one part of this
  // screen that changes under the reader — could only be re-read by leaving
  // and remounting.
  const activityQuery = useActivity(tier, canReadActivity);
  const canRefresh = connected && canReadActivity;

  return (
    <Screen
      testID="activity-screen"
      onRefresh={canRefresh ? () => void activityQuery.refetch() : undefined}
      refreshing={canRefresh && activityQuery.isFetching && activityQuery.data !== undefined}
      // `0` is "never loaded", and `formatLastUpdated` would title that
      // "Not loaded yet" over a pull the skeleton is already answering.
      refreshTitle={
        canRefresh && activityQuery.dataUpdatedAt
          ? formatLastUpdated(activityQuery.dataUpdatedAt)
          : undefined
      }
    >
      {connected ? (
        <Text variant="caption" tone="secondary">
          The OpenRouter API has no list endpoint for individual requests.
        </Text>
      ) : null}

      {!connected && credentialPending ? (
        <SkeletonList rows={4} />
      ) : connected ? (
        // Management keys lead with the rollup; a regular key cannot read it,
        // so the lookup (the one thing it *can* do here) leads and the gate
        // explaining the missing rollup follows below it.
        canReadActivity ? (
          <>
            <RollupSection query={activityQuery} enabled={canReadActivity} />
            <LookupSection enabled={canReadGeneration} />
          </>
        ) : (
          <>
            <LookupSection enabled={canReadGeneration} />
            <RollupSection query={activityQuery} enabled={canReadActivity} />
          </>
        )
      ) : (
        <EmptyState
          title={credentialStatus === 'invalid' ? 'That key was rejected' : 'No account connected'}
          body={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different key to look up a request; the 30-day rollup needs a Management key.'
              : 'Connect a key to look up a request. Reading the 30-day rollup needs a Management key.'
          }
          action={<Button label="Connect a key" block onPress={() => router.push('/connect')} />}
        />
      )}

      <Text variant="micro" tone="tertiary">
        Sources: GET /api/v1/activity (30 completed UTC days, one row per day × model × endpoint)
        and GET /api/v1/generation?id= (one record; there is no list endpoint). Nothing is cached
        locally and nothing is inferred.
      </Text>
    </Screen>
  );
}

/* ---------------------------------------------------------------- lookup -- */

/**
 * A generation id is `gen-` plus the URL-safe tail; anything else is not one.
 *
 * The match must be *anchored* at a non-id boundary — start of the input,
 * whitespace, or a URL/prose delimiter (`/`, `?`, `#`, `=`, a quote, …) — so
 * `oxygen-…` cannot match by containing `gen-…` as a substring.
 */
const GENERATION_ID_PATTERN = /(?:^|[\s/?#'"=(<:])(gen-[A-Za-z0-9_-]+)/;

/**
 * Extracts the id from whatever was pasted, in two steps:
 *
 *   1. anchored extraction on the raw input, so Logs URLs and prose still
 *      work;
 *   2. if that only found a fragment (or nothing), strip ALL whitespace and
 *      retry — a wrapped paste (`gen-ab\ncd123…`, copied from a terminal or
 *      email line break) joins back into the full id instead of silently
 *      truncating at the break and fetching a fragment that 404s. The
 *      joined match is preferred only when it extends the raw match, so an
 *      ordinary prose hit followed by other words is not glued to them.
 *
 * `null` means neither step found a confident id: the caller shows the
 * format error rather than fetching a fragment or rewriting the field to
 * one. The field is only ever rewritten to a confidently extracted id.
 */
function extractGenerationId(input: string): string | null {
  const match = input.match(GENERATION_ID_PATTERN);
  const raw = match?.[1] ?? null;
  if (!raw) {
    return input.replace(/\s+/g, '').match(GENERATION_ID_PATTERN)?.[1] ?? null;
  }
  // Extend the raw match only across whitespace runs that contain a line
  // break (the wrapped-paste case), joining id-shaped segments. A space
  // after a complete id in prose never joins — and if words follow the
  // joined continuation, the paste is prose with a complete id in it, so
  // the raw anchored match wins over a glued guess.
  let candidate = raw;
  let end = (match?.index ?? 0) + (match?.[0].length ?? raw.length);
  for (;;) {
    const ws = input.slice(end).match(/^\s+/);
    if (!ws || !ws[0].includes('\n')) break;
    const segStart = end + ws[0].length;
    const seg = input.slice(segStart).match(/^[A-Za-z0-9_-]+/)?.[0];
    if (!seg) break;
    candidate += seg;
    end = segStart + seg.length;
  }
  if (candidate === raw) return raw;
  const after = input.slice(end);
  if (after === '' || /^\s*$/.test(after) || /^[/?#'"\])}>.,;:]/.test(after)) {
    return candidate;
  }
  return raw;
}

/**
 * The only per-request view the API supports.
 *
 * The navigation is deliberately *deferred*: `Link` would route to
 * `/generation/[id]` before the id had been checked, so the failure would land
 * on the detail screen instead of here. Pressing the button fetches first and
 * navigates only on success, which is why this uses the router directly.
 */
function LookupSection({ enabled }: { enabled: boolean }) {
  const theme = useTheme();
  const router = useRouter();
  const online = useIsOnline();

  const [input, setInput] = useState('');
  const [lookup, setLookup] = useState<string | null>(null);
  const [formatError, setFormatError] = useState<string | null>(null);
  const navigated = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const submitTokenRef = useRef(0);
  const lookupRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    lookupRef.current = lookup;
  }, [lookup]);

  const query = useGeneration(lookup);
  const { refetch } = query;
  const isFetching = query.isFetching;

  const open = useCallback(
    (id: string, data: { id?: string | null } | undefined) => {
      router.push({ pathname: '/generation/[id]', params: { id: data?.id ?? id } });
    },
    [router]
  );

  // One change path for typing, the Paste button and Clear alike, so the
  // stale-error rule below cannot be bypassed by pasting: editing the field
  // to anything other than the submitted id clears that lookup immediately.
  // The error block is keyed on `lookup`, so leaving it set rendered a failure
  // under visibly new text — reading as though the new text had already
  // failed. Clearing on divergence is what makes the error mean "this id".
  const handleChange = useCallback(
    (text: string) => {
      submitTokenRef.current += 1;
      setInput(text);
      setFormatError(null);
      if (lookup && text.trim() !== lookup) setLookup(null);
    },
    [lookup]
  );

  const clearInput = useCallback(() => {
    submitTokenRef.current += 1;
    setInput('');
    setFormatError(null);
    setLookup(null);
    navigated.current = null;
  }, []);

  const pasteFromClipboard = useCallback(() => {
    void (async () => {
      try {
        const text = await Clipboard.getStringAsync();
        if (text) handleChange(text);
      } catch {
        // Clipboard reads can be denied or unavailable; the field stays
        // editable by hand, which is the fallback that needs no permission.
      }
    })();
  }, [handleChange]);

  const submit = useCallback(() => {
    // A pasted Logs/activity URL is the common way an id arrives here, and it
    // is not itself an id. Extract the `gen-…` tail first (see
    // `extractGenerationId` for the wrapped-paste join); the field is then
    // rewritten to the canonical id so what is shown is what was fetched.
    const extracted = extractGenerationId(input);
    if (!extracted) {
      // No id-shaped text at all — spaces, a truncated paste, the literal
      // placeholder. Say so locally instead of spending a round-trip to be
      // told the same thing generically ("not found, or this key cannot see
      // it" is a server answer, and this is not a server question).
      setFormatError('That is not a gen-… id — remove any spaces and paste only the id.');
      return;
    }
    setFormatError(null);
    if (extracted !== input) setInput(extracted);
    navigated.current = null;
    // A second press with the same id changes no state, so `setLookup(extracted)`
    // is a no-op and the effect below never runs again: "Open request" was a
    // dead button after a failed lookup (where the user has nothing else to
    // change but the id they just retyped) and after coming back from the
    // detail screen. Re-reading the id is what the press means, so that path
    // goes through the refetch's own answer instead of through state.
    //
    // It has to: a refetch that answers with deeply-equal data keeps the
    // previous `data` reference, and the effect's guard is `lookup` — so
    // neither dep would change and the navigation would be skipped. The
    // keyboard's Return key reaches this same handler while a fetch is in
    // flight (the Button's `loading` disables only the Button), so the
    // same-id re-read is skipped mid-flight; switching to a *new* id
    // mid-flight is still allowed, and React Query answers by key change.
    submitTokenRef.current += 1;
    const token = submitTokenRef.current;
    if (extracted === lookup) {
      if (isFetching) return;
      const id = extracted;
      void refetch().then((result) => {
        if (!mountedRef.current || submitTokenRef.current !== token || lookupRef.current !== id)
          return;
        if (result.isSuccess) open(id, result.data);
      });
      return;
    }
    setLookup(extracted);
  }, [input, isFetching, lookup, open, refetch]);

  useEffect(() => {
    if (!lookup || !query.isSuccess) return;
    if (navigated.current === lookup) return;
    navigated.current = lookup;
    open(lookup, query.data);
  }, [lookup, open, query.isSuccess, query.data]);

  if (!enabled) {
    // Not a Management-key gate: `GET /generation` is available to every
    // credential class, so this can only be reached without a key at all.
    return (
      <EmptyState
        title="No key to authenticate with"
        body="Reading a generation record needs an OpenRouter API key. Connect one and the lookup will work."
        action={<Button label="Connect a key" block onPress={() => router.push('/connect')} />}
      />
    );
  }

  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <SectionHeader title="Look up a request" />

      <Text variant="caption" tone="secondary">
        Enter a gen-… id — from a completion stream or header, or the Logs dashboard.
      </Text>
      <Disclosure title="Where the id appears">
        <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
          The same id is on every chunk of a chat completion (present on the first one), in the
          X-Generation-Id response header, and in the body of /generation.
        </Text>
      </Disclosure>

      <TextField
        accessibilityLabel="Generation ID"
        mono
        inputFontSize={16}
        value={input}
        onChangeText={handleChange}
        onSubmitEditing={submit}
        placeholder="gen-…"
        hint="Format: gen-… followed by letters, digits, - or _"
        error={formatError}
        autoComplete="off"
        returnKeyType="go"
        trailing={
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs }}>
            {input.length > 0 ? (
              <IconButton label="Clear generation ID" size={36} onPress={clearInput}>
                <Icon name="close" size={16} tone="tertiary" />
              </IconButton>
            ) : null}
            <Button
              label="Paste"
              variant="ghost"
              size="sm"
              onPress={pasteFromClipboard}
              accessibilityHint="Paste a generation id from the clipboard"
            />
          </View>
        }
        style={{ marginTop: theme.spacing.md }}
      />

      <View style={{ marginTop: theme.spacing.md }}>
        <Button
          label="Open request"
          block
          disabled={input.trim().length === 0}
          loading={query.isFetching}
          onPress={submit}
          accessibilityHint="Fetches the request from OpenRouter, then opens its detail page"
        />
      </View>

      {lookup && query.isError ? (
        <View style={{ marginTop: theme.spacing.lg }}>
          <ErrorState
            compact
            error={toApiError(query.error)}
            onRetry={() => void query.refetch()}
            busy={query.isFetching}
          />
          <Text variant="micro" tone="tertiary" center style={{ marginTop: theme.spacing.sm }}>
            Nothing was opened. The id was not found, or this key cannot see it.
          </Text>
        </View>
      ) : null}

      {/* Submitted while offline: the query is paused, not failed, and
          will run on reconnect (TanStack resumes paused queries). Say so
          instead of leaving a pressed button that appears to do nothing. */}
      {lookup && isOfflinePending(query.isPending, query.fetchStatus, online) ? (
        <Text variant="caption" tone="secondary" center style={{ marginTop: theme.spacing.lg }}>
          Waiting for connection — the lookup runs when you are back online.
        </Text>
      ) : null}

      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: theme.spacing.md,
          marginTop: theme.spacing.lg,
        }}
      >
        <Text variant="micro" tone="tertiary" style={{ flex: 1 }}>
          Looking for an id you do not have? It is in every row of the Logs dashboard.
        </Text>
        {/* A bare `Text` inside a `Link` is a ~20pt hit area. The wrapper
            carries the 44pt minimum; padding on the text itself would be
            clipped by the footer's own padding. */}
        <Link
          href={LOGS_URL}
          accessibilityRole="link"
          accessibilityLabel="Open the logs"
          accessibilityHint="Opens openrouter.ai in your browser"
          style={{ minHeight: 44, justifyContent: 'center' }}
        >
          <Text variant="captionStrong" tone="accent">
            Open the logs
          </Text>
        </Link>
      </View>
    </Surface>
  );
}

/* ---------------------------------------------------------------- rollup -- */

/**
 * Bars drawn before `summarizeActivity`'s `toRanked` folds the remainder into
 * one "N more" row. The collapsed row has to survive to the renderer or the
 * bars' shares stop adding up to 100%.
 */
const ROLLUP_BAR_LIMIT = 8;

/**
 * The noun `RankedBars` frames its generated summary with. The summary itself
 * — entry count and every rendered row with values — is built by the
 * component from the rows actually rendered, so the two can never disagree;
 * all this needs to add is the window, which the chart cannot know.
 */

/** Zero-spend re-valuation: primary column becomes tokens (fallback requests). */
function revalueActivityBars(bars: readonly RankedItem[]): {
  items: RankedItem[];
  metric: 'tokens' | 'requests' | null;
} {
  if (bars.length === 0 || bars[0]?.hasShare !== false) return { items: [...bars], metric: null };
  const tokenTotal = bars.reduce((sum, i) => sum + i.tokens, 0);
  const metric = tokenTotal > 0 ? 'tokens' : 'requests';
  return {
    items: bars.map((i) => ({ ...i, value: metric === 'tokens' ? i.tokens : i.requestCount })),
    metric,
  };
}
const ROLLUP_WINDOW = 'over the last 30 completed days';

interface DayBucket {
  date: string;
  cost: number;
  requests: number;
  tokens: number;
}

function RollupSection({
  enabled,
  query,
}: {
  enabled: boolean;
  query: ReturnType<typeof useActivity>;
}) {
  const theme = useTheme();
  const router = useRouter();
  const online = useIsOnline();

  const rows = useMemo<ActivityItem[]>(() => query.data ?? [], [query.data]);
  const summary = useMemo(() => summarizeActivity(rows), [rows]);
  const modelDisplay = useMemo(() => revalueActivityBars(summary.topModels), [summary.topModels]);
  const providerDisplay = useMemo(
    () => revalueActivityBars(summary.topProviders),
    [summary.topProviders]
  );

  /**
   * One row per UTC day, summed across every model and endpoint the rollup
   * carries. This is the closest honest approximation to a history view: real
   * data, aggregated — never dressed up as individual requests.
   */
  const days = useMemo<DayBucket[]>(() => {
    const byDate = new Map<string, DayBucket>();
    for (const row of rows) {
      const date = row.date ?? 'unknown';
      const bucket = byDate.get(date) ?? { date, cost: 0, requests: 0, tokens: 0 };
      bucket.cost += row.usage ?? 0;
      bucket.requests += row.requests ?? 0;
      bucket.tokens += (row.prompt_tokens ?? 0) + (row.completion_tokens ?? 0);
      byDate.set(date, bucket);
    }
    return [...byDate.values()].sort((a, b) => {
      // An undated row is not "the newest day". Sorting it by its literal
      // string put `unknown` above every real date, so the first row of the
      // list was a row with no date in it.
      if (a.date === 'unknown') return 1;
      if (b.date === 'unknown') return -1;
      return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
    });
  }, [rows]);

  /** Days that actually have a date — the header count must match the list. */
  const datedDays = useMemo(() => days.filter((day) => day.date !== 'unknown'), [days]);
  // The list renders `days`, which can include a row the rollup sent without a
  // date. A strip that says "3 days" above four rows is a count the reader can
  // see is wrong, and there is no reading of it that explains the extra row.
  const undatedRows = days.length - datedDays.length;

  // Free-only windows re-value "By day" onto traffic, mirroring the hero and
  // `revalueActivityBars` above: tokens take the promoted value slot (fallback:
  // requests when no tokens were reported at all). The gate is the global
  // `summary.spendFree`, never a per-day cost, and the metric is chosen once
  // for the whole list — mixing $0.00, token and request figures down one
  // right-aligned column would make the rows incomparable at a glance. When
  // requests are promoted the subtitle is dropped rather than demoted to a
  // wall of "0 tok" — the token figure is zero (or unreported) for every day.
  const freeDayMetric: 'tokens' | 'requests' | null = summary.spendFree
    ? summary.promptTokens + summary.completionTokens > 0
      ? 'tokens'
      : 'requests'
    : null;

  const openModel = useCallback(
    (item: RankedItem) => {
      if (item.key === '__other__' || !item.key.includes('/')) return;
      router.push({ pathname: '/model/[id]', params: { id: item.key } });
    },
    [router]
  );

  if (!enabled) {
    return <ManagementGate capability="activity.rollup" />;
  }

  // Paused-pending has no error to show — the read simply never starts
  // while there is no connection — so name that instead of holding the
  // skeletons indefinitely, as Overview/Models/Keys already do.
  if (isOfflinePending(query.isPending, query.fetchStatus, online)) {
    return (
      <ErrorState
        error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
      />
    );
  }

  if (query.isPending) {
    return (
      <Section>
        <SkeletonStats count={3} />
        <SkeletonList rows={6} />
      </Section>
    );
  }

  if (query.isError && query.data === undefined) {
    return (
      <ErrorState
        error={toApiError(query.error)}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
      />
    );
  }

  // Only a settled read may claim an empty window: a pending/paused read
  // that somehow reaches here has measured nothing.
  if (summary.isEmpty && query.data !== undefined) {
    return (
      <EmptyState
        title="No activity in the last 30 days"
        body="Covers the last 30 completed UTC days — today's requests show up tomorrow."
        action={
          <Button label="Check again" variant="secondary" onPress={() => void query.refetch()} />
        }
      />
    );
  }

  const cellStyle = {
    width: '50%' as const,
    paddingBottom: theme.spacing.lg,
    paddingRight: theme.spacing.sm,
  };

  return (
    <Section>
      {query.isError && query.data !== undefined ? (
        <PartialNotice failedCount={1} noun="refresh" onRetry={() => void query.refetch()} />
      ) : null}
      <SectionHeader
        title="Last 30 completed days"
        action={
          <FreshnessNote
            timestamp={query.dataUpdatedAt || null}
            suffix=""
            error={query.data !== undefined && query.isError ? toApiError(query.error) : null}
          />
        }
      />

      <Surface level="base" padding={theme.spacing.lg}>
        {/*
         * Spend is the featured figure and takes the full width alone; the
         * four supporting stats then tile a clean 2x2. The previous layout
         * put all five in one wrapping 50% grid, stranding "Cost per
         * request" alone in a half-width third row — and when BYOK spend
         * existed it appended a second half-width cell outside the grid,
         * breaking the rhythm the eye had just learned.
         */}
        {summary.spendFree ? (
          // Free-only window: a $0.00 Spend hero would bury the traffic that
          // actually happened, so tokens (fallback requests) take the hero
          // slot and the zero spend is stated in words, mirroring
          // Overview/Usage.
          <View testID="activity-spend-stat" style={{ width: '100%' }}>
            {summary.promptTokens + summary.completionTokens > 0 ? (
              <>
                <Text variant="overline" tone="tertiary">
                  Tokens
                </Text>
                <Text
                  variant="display"
                  accessibilityLabel={`${formatInteger(summary.promptTokens + summary.completionTokens)} tokens`}
                >
                  {formatTokens(summary.promptTokens + summary.completionTokens)}
                </Text>
              </>
            ) : (
              <>
                <Text variant="overline" tone="tertiary">
                  Requests
                </Text>
                <Text
                  variant="display"
                  accessibilityLabel={`${formatInteger(summary.requests)} requests`}
                >
                  {formatInteger(summary.requests)}
                </Text>
              </>
            )}
            <Text variant="captionStrong" tone="secondary">
              All requests free in this window
            </Text>
            <Text variant="caption" tone="tertiary">
              {`${formatInteger(summary.requests)} requests · ${formatMoney(0)} spend`}
            </Text>
          </View>
        ) : (
          <View testID="activity-spend-stat" style={{ width: '100%' }}>
            <Text variant="overline" tone="tertiary">
              Spend
            </Text>
            <MoneyDisplay amount={summary.totalCost} caption="OpenRouter credit spend only" />
          </View>
        )}

        <View
          testID="activity-stat-grid"
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            marginTop: theme.spacing.lg,
          }}
        >
          <StatGridItem
            style={cellStyle}
            label="Requests"
            value={formatInteger(summary.requests)}
            detail="All endpoints"
          />
          <StatGridItem
            style={cellStyle}
            label="Tokens"
            value={formatTokens(summary.promptTokens + summary.completionTokens)}
            detail={
              summary.hasReasoning
                ? `${formatTokens(summary.reasoningTokens)} reasoning`
                : 'Reasoning not reported'
            }
          />
          <StatGridItem
            style={cellStyle}
            label="Active days"
            value={`${summary.activeDays}/30`}
            detail="Days with at least one request"
          />
          <StatGridItem
            style={cellStyle}
            label="Cost per request"
            value={formatMoney(summary.costPerRequest)}
            detail={
              summary.tokensPerRequest === null
                ? 'No requests to average over'
                : `with ${formatTokens(summary.tokensPerRequest)} tokens`
            }
          />
        </View>

        {/*
         * BYOK spend is a *separate* ledger, and hiding it makes a BYOK-heavy
         * account look almost idle. `usage` on an activity row is credit
         * spend; `byok_usage_inference` is the upstream provider's own cost,
         * estimated at market rates and billed to the provider rather than to
         * OpenRouter. Summing them is what OpenRouter's own `total_usage`
         * metric does, so this row is the only place the app can show the
         * combined figure without pretending it came from one of them. It is
         * a divided row inside the same card — full width, below the grid —
         * never another grid cell.
         */}
        {summary.byokCost > 0 ? (
          <View
            style={{
              borderTopWidth: theme.hairline,
              borderColor: theme.colors.separator,
              paddingTop: theme.spacing.md,
              marginTop: theme.spacing.xs,
            }}
          >
            <Stat
              label="BYOK spend"
              value={formatMoney(summary.byokCost)}
              detail="Billed to your provider, not OpenRouter · estimated at market rates"
            />
          </View>
        ) : null}

        <Text
          variant="micro"
          tone="tertiary"
          style={{ marginTop: theme.spacing.lg, lineHeight: theme.type.micro.lineHeight }}
        >
          {[
            'Reasoning tokens are already counted inside completion tokens.',
            summary.byokCost > 0
              ? `Spend above is OpenRouter credit only. True total spend across both ledgers is ${formatMoney(summary.totalCost + summary.byokCost)}.`
              : null,
            `${summary.distinctModels} models across ${summary.distinctProviders} providers ran in the window.`,
          ]
            .filter(Boolean)
            .join(' ')}
        </Text>
      </Surface>

      <Section>
        <SectionHeader
          title="By day"
          action={
            <Text variant="micro" tone="tertiary" tabular>
              {`${datedDays.length} ${datedDays.length === 1 ? 'day' : 'days'}${
                undatedRows > 0 ? ` · ${undatedRows} undated` : ''
              }`}
            </Text>
          }
        />
        <Surface level="base" bordered style={{ overflow: 'hidden' }}>
          {days.map((day) => (
            <ListRow
              key={day.date}
              title={formatDayLabel(day.date)}
              subtitle={
                day.date === 'unknown'
                  ? 'Row without a date'
                  : freeDayMetric === 'tokens'
                    ? `${formatInteger(day.requests)} req`
                    : freeDayMetric === 'requests'
                      ? undefined
                      : `${formatInteger(day.requests)} req · ${formatTokens(day.tokens)} tok`
              }
              value={
                freeDayMetric === 'tokens'
                  ? formatTokens(day.tokens)
                  : freeDayMetric === 'requests'
                    ? formatInteger(day.requests)
                    : formatMoney(day.cost)
              }
              style={{ paddingVertical: theme.spacing.sm, minHeight: 44 }}
            />
          ))}
        </Surface>
      </Section>

      <Section>
        <SectionHeader
          title={
            modelDisplay.metric
              ? `Spend by model — all $0, ranked by ${modelDisplay.metric}`
              : 'Spend by model'
          }
          scope="30D"
        />
        <RankedBars
          items={modelDisplay.items}
          maxRows={ROLLUP_BAR_LIMIT + 1}
          accessibilityLabel={`Spend by model, ${ROLLUP_WINDOW}${modelDisplay.metric ? `, all $0, ranked by ${modelDisplay.metric}` : ''}`}
          formatValue={
            modelDisplay.metric === 'tokens'
              ? (v) => formatTokens(v)
              : modelDisplay.metric === 'requests'
                ? (v) => formatInteger(v)
                : (v) => formatMoney(v)
          }
          formatDetail={
            modelDisplay.metric
              ? (item) =>
                  item.requestCount > 0 ? `${formatInteger(item.requestCount)} req` : undefined
              : (item) => (item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined)
          }
          onPressItem={openModel}
        />
      </Section>

      <Section>
        <SectionHeader
          title={
            providerDisplay.metric
              ? `Spend by provider — all $0, ranked by ${providerDisplay.metric}`
              : 'Spend by provider'
          }
          scope="30D"
        />
        <RankedBars
          items={providerDisplay.items}
          maxRows={ROLLUP_BAR_LIMIT + 1}
          accessibilityLabel={`Spend by provider, ${ROLLUP_WINDOW}${providerDisplay.metric ? `, all $0, ranked by ${providerDisplay.metric}` : ''}`}
          formatValue={
            providerDisplay.metric === 'tokens'
              ? (v) => formatTokens(v)
              : providerDisplay.metric === 'requests'
                ? (v) => formatInteger(v)
                : (v) => formatMoney(v)
          }
          formatDetail={
            providerDisplay.metric
              ? (item) =>
                  item.requestCount > 0 ? `${formatInteger(item.requestCount)} req` : undefined
              : (item) => (item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined)
          }
        />
      </Section>
    </Section>
  );
}

function StatGridItem({
  label,
  value,
  detail,
  style,
}: {
  label: string;
  value: string;
  detail: string;
  style?: React.ComponentProps<typeof View>['style'];
}) {
  return (
    <View style={style}>
      <Stat label={label} value={value} detail={detail} />
    </View>
  );
}
