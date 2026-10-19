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
 *   1. **A generation lookup** — the only per-request view the API supports. You
 *      supply a `gen-…` id and the app fetches the authoritative record before
 *      navigating, so a bad id produces a real error here rather than an
 *      error screen three taps away.
 *   2. **The 30-day rollup** — `GET /activity`, one row per (day x model x
 *      endpoint), over the last 30 *completed* UTC days. Today is never in it.
 *      This is an aggregate, and every number on this screen is labelled as one.
 */

import { Link, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';

import { RankedBars } from '../components/charts';
import { ManagementGate } from '../components/ManagementGate';
import {
  Button,
  EmptyState,
  ErrorState,
  ListRow,
  Screen,
  Section,
  SectionHeader,
  SkeletonList,
  SkeletonStats,
  Stat,
  Surface,
  Text,
} from '../components/ui';
import { toApiError } from '../lib/api/errors';
import type { ActivityItem } from '../lib/api/schemas';
import type { RankedItem } from '../lib/analytics/series';
import { summarizeActivity } from '../lib/analytics/summary';
import { formatDayLabel, formatLastUpdated } from '../lib/format/dates';
import { formatInteger, formatMoney, formatPercent, formatTokens } from '../lib/format/numbers';
import { useActivity, useGeneration } from '../hooks/queries';
import { LOGS_URL as LOGS } from '../lib/api/capabilities';
import { useCan, useCredentialTier, useIsConnected } from '../state/credential';
import { useTheme } from '../theme/ThemeProvider';

const LOGS_URL = LOGS;

/* ---------------------------------------------------------------- screen -- */

export default function ActivityScreen() {
  const router = useRouter();

  const connected = useIsConnected();
  const canReadGeneration = useCan('generation.detail');
  const canReadActivity = useCan('activity.rollup');

  return (
    <Screen testID="activity-screen">
      {connected ? (
        <Text variant="callout" tone="secondary">
          The OpenRouter public API has no endpoint that lists individual requests.{' '}
          <Text variant="captionStrong">
            Anything that looks like a request log on a phone is showing you something it did not
            fetch.
          </Text>
        </Text>
      ) : null}

      {connected ? (
        <LookupSection enabled={canReadGeneration} />
      ) : (
        <EmptyState
          title="No account connected"
          body="Connect an OpenRouter key to look up a request and to read the 30-day rollup."
          action={<Button label="Connect a key" block onPress={() => router.push('/connect')} />}
        />
      )}

      {connected ? <RollupSection enabled={canReadActivity} /> : null}

      <Text variant="micro" tone="tertiary" style={{ lineHeight: 16 }}>
        Everything on this screen comes from GET /api/v1/activity (30 completed UTC days, one row
        per day × model × endpoint) and GET /api/v1/generation?id=. Nothing is cached locally and
        nothing is inferred.
      </Text>
    </Screen>
  );
}

/* ---------------------------------------------------------------- lookup -- */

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

  const [input, setInput] = useState('');
  const [lookup, setLookup] = useState<string | null>(null);
  const navigated = useRef<string | null>(null);

  const query = useGeneration(lookup);
  const { refetch } = query;
  const trimmed = input.trim();

  const open = useCallback(
    (id: string, data: { id?: string | null } | undefined) => {
      router.push({ pathname: '/generation/[id]', params: { id: data?.id ?? id } });
    },
    [router]
  );

  const submit = useCallback(() => {
    if (trimmed.length === 0) return;
    navigated.current = null;
    // A second press with the same id changes no state, so `setLookup(trimmed)`
    // is a no-op and the effect below never runs again: "Open request" was a
    // dead button after a failed lookup (where the user has nothing else to
    // change but the id they just retyped) and after coming back from the
    // detail screen. Re-reading the id is what the press means, so that path
    // goes through the refetch's own answer instead of through state.
    //
    // It has to: a refetch that answers with deeply-equal data keeps the
    // previous `data` reference, and the effect's guard is `lookup` — so
    // neither dep would change and the navigation would be skipped.
    if (trimmed === lookup) {
      const id = trimmed;
      void refetch().then((result) => {
        if (result.isSuccess) open(id, result.data);
      });
      return;
    }
    setLookup(trimmed);
  }, [lookup, open, refetch, trimmed]);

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

      <Text variant="callout" tone="secondary">
        OpenRouter has no list endpoint for requests, so a per-request view needs the id itself. It
        is returned in the SSE stream of a chat completion — the same `id` on every chunk, present
        on the first one — as the `X-Generation-Id` response header, and in the body of{' '}
        <Text variant="captionStrong">/generation</Text>. It is also listed in the Logs dashboard.
      </Text>

      <TextInput
        value={input}
        onChangeText={setInput}
        onSubmitEditing={submit}
        placeholder="gen-…"
        placeholderTextColor={theme.colors.textTertiary}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        spellCheck={false}
        returnKeyType="go"
        accessibilityLabel="Generation ID"
        accessibilityHint="The gen- identifier for a request, as returned by a chat completion"
        // 48pt, above the 44pt minimum, so the field is comfortable to hit
        // one-handed while the keyboard is open.
        style={{
          marginTop: theme.spacing.md,
          height: 48,
          borderRadius: theme.radius.md,
          borderWidth: theme.hairline,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surfaceSunken,
          paddingHorizontal: theme.spacing.lg,
          color: theme.colors.text,
          fontSize: theme.type.mono.fontSize,
        }}
      />

      <View style={{ marginTop: theme.spacing.md }}>
        <Button
          label="Open request"
          block
          disabled={trimmed.length === 0}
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
          />
          <Text variant="micro" tone="tertiary" center style={{ marginTop: theme.spacing.sm }}>
            Nothing was opened. The id was not found, or this key cannot see it.
          </Text>
        </View>
      ) : null}

      <View style={[styles.lookupFooter, { marginTop: theme.spacing.lg }]}>
        <Text variant="micro" tone="tertiary" style={styles.lookupFooterText}>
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
          style={styles.logsLink}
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
 * — entry count, the top three with their values and shares — is built by the
 * component from the rows actually rendered, so the two can never disagree;
 * all this needs to add is the window, which the chart cannot know.
 */
const ROLLUP_WINDOW = 'over the last 30 completed days';

interface DayBucket {
  date: string;
  cost: number;
  requests: number;
  tokens: number;
}

function RollupSection({ enabled }: { enabled: boolean }) {
  const theme = useTheme();
  const router = useRouter();
  const tier = useCredentialTier();
  const query = useActivity(tier, enabled);

  const rows = useMemo<ActivityItem[]>(() => query.data ?? [], [query.data]);
  const summary = useMemo(() => summarizeActivity(rows), [rows]);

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

  if (query.isLoading) {
    return (
      <Section>
        <SkeletonStats count={3} />
        <SkeletonList rows={6} />
      </Section>
    );
  }

  if (query.isError) {
    return <ErrorState error={toApiError(query.error)} onRetry={() => void query.refetch()} />;
  }

  if (summary.isEmpty) {
    return (
      <EmptyState
        title="No activity in the last 30 days"
        body="The rollup covers the last 30 completed UTC days. Anything OpenRouter routes for this account will show up here the day after it runs — so an account that made requests a few hours ago is genuinely empty, not broken."
        action={
          <Button label="Try again" variant="secondary" onPress={() => void query.refetch()} />
        }
      />
    );
  }

  return (
    <Section>
      <SectionHeader
        title="Last 30 completed days"
        action={
          <Text variant="micro" tone="tertiary" tabular>
            {formatLastUpdated(query.dataUpdatedAt)}
          </Text>
        }
      />

      <Surface level="base" padding={theme.spacing.lg}>
        <View style={styles.statGrid}>
          <StatGridItem
            label="Spend"
            value={formatMoney(summary.totalCost)}
            detail="OpenRouter credit spend only"
          />
          <StatGridItem
            label="Requests"
            value={formatInteger(summary.requests)}
            detail="All endpoints"
          />
          <StatGridItem
            label="Tokens"
            value={formatTokens(summary.promptTokens + summary.completionTokens)}
            detail={`${formatTokens(summary.reasoningTokens)} reasoning`}
          />
          <StatGridItem
            label="Active days"
            value={`${summary.activeDays}/30`}
            detail="Days with at least one request"
          />
          <StatGridItem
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
         * combined figure without pretending it came from one of them.
         */}
        {summary.byokCost > 0 ? (
          <View style={{ marginTop: theme.spacing.sm }}>
            <StatGridItem
              label="BYOK spend"
              value={formatMoney(summary.byokCost)}
              detail="Billed to your provider, not OpenRouter · estimated at market rates"
            />
          </View>
        ) : null}

        <Text
          variant="micro"
          tone="tertiary"
          style={{ marginTop: theme.spacing.lg, lineHeight: 16 }}
        >
          {[
            'This is an aggregate, not a log. Reasoning tokens are already counted inside completion tokens.',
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
        <Surface level="base" bordered style={styles.dayList}>
          {days.map((day) => (
            <ListRow
              key={day.date}
              title={formatDayLabel(day.date)}
              subtitle={
                day.date === 'unknown'
                  ? 'Row without a date'
                  : `${formatInteger(day.requests)} req · ${formatTokens(day.tokens)} tok`
              }
              value={formatMoney(day.cost)}
              style={styles.dayRow}
            />
          ))}
        </Surface>
      </Section>

      <Section>
        <SectionHeader
          title="Spend by model"
          action={
            <Text variant="micro" tone="tertiary" tabular>
              30D
            </Text>
          }
        />
        <RankedBars
          items={summary.topModels}
          maxRows={ROLLUP_BAR_LIMIT + 1}
          accessibilityLabel={`Spend by model, ${ROLLUP_WINDOW}`}
          colors={theme.series}
          formatValue={(v) => formatMoney(v)}
          formatDetail={(item) => formatPercent(item.share, { decimals: 0 })}
          onPressItem={openModel}
        />
      </Section>

      <Section>
        <SectionHeader
          title="Spend by provider"
          action={
            <Text variant="micro" tone="tertiary" tabular>
              30D
            </Text>
          }
        />
        <RankedBars
          items={summary.topProviders}
          maxRows={ROLLUP_BAR_LIMIT + 1}
          accessibilityLabel={`Spend by provider, ${ROLLUP_WINDOW}`}
          colors={theme.series}
          formatValue={(v) => formatMoney(v)}
          formatDetail={(item) => formatPercent(item.share, { decimals: 0 })}
        />
      </Section>
    </Section>
  );
}

function StatGridItem({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <View style={styles.statCell}>
      <Stat label={label} value={value} detail={detail} />
    </View>
  );
}

/* ---------------------------------------------------------------- styles -- */

const styles = StyleSheet.create({
  lookupFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  lookupFooterText: { flex: 1 },
  logsLink: { minHeight: 44, justifyContent: 'center' },
  statGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  statCell: { width: '50%', paddingBottom: 18, paddingRight: 8 },
  dayList: { overflow: 'hidden' },
  dayRow: { paddingVertical: 10, minHeight: 44 },
});
