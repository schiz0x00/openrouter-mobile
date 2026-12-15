/**
 * Activity: the 30-day rollup (`GET /activity`, completed UTC days) plus a
 * single-generation lookup (`GET /generation?id=`). The API has no list
 * endpoint for generations, so the lookup fetches before navigating.
 */

import * as Clipboard from 'expo-clipboard';
import { useIsFocused, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';

import { RankedBars } from '../components/charts';
import { isPressableModelKey } from '../components/charts/DonutChart';
import { VendorLogo } from '../components/VendorLogo';
import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
  announce,
  Button,
  CredentialSettleAnnouncer,
  Disclosure,
  EmptyState,
  ErrorState,
  InlineLink,
  isOfflinePending,
  IconButton,
  ListRow,
  MoneyDisplay,
  NoKeyState,
  RowGroup,
  Skeleton,
  PartialNotice,
  Screen,
  Section,
  SectionHeader,
  SkeletonList,
  SkeletonPulse,
  Stat,
  Surface,
  Text,
  TextField,
  useScaledLineHeight,
} from '../components/ui';
import { NO_KEY_HEADLINES } from '../components/ui/States';
import { Icon } from '../components/ui/Icon';
import { ApiError, toApiError } from '../lib/api/errors';
import { validGenerationId, type ActivityItem } from '../lib/api/schemas';
import type { RankedItem } from '../lib/analytics/series';
import { saturatedAdd, summarizeActivity, validCalendarDay } from '../lib/analytics/summary';
import { formatDayLabel, formatLastUpdated } from '../lib/format/dates';
import { formatInteger, formatMoney, formatPercent, formatTokens } from '../lib/format/numbers';
import { useActivity, useGeneration, useProviderIconsWithMeta } from '../hooks/queries';
import { useIsAppActive, useIsOnline, useTabFocused } from '../hooks/useTabWarm';
import { LOGS_URL } from '../lib/api/capabilities';
import { openExternalOrSay } from '../lib/external';
import {
  extractGenerationId,
  GENERATION_ID_MAX_LENGTH,
  looksLikeCredential,
} from './activity-generation-id';
import {
  useCan,
  useCredentialEpoch,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../state/credential';
import { useTheme } from '../theme/ThemeProvider';

/* ---------------------------------------------------------------- screen -- */

export default function ActivityScreen() {
  const router = useRouter();

  const connected = useIsConnected();
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialError = useCredentialStore((s) => s.error);
  // `isRevalidating` is subscribed in CredentialCheckingError only,
  // so credential probes don't re-render the whole screen.
  const verifyCredential = useCredentialStore((s) => s.verify);
  const tier = useCredentialTier();
  const canReadActivity = useCan('activity.rollup');

  // The rollup query lives here so Screen's pull-to-refresh can name it.
  const activityQuery = useActivity(tier, canReadActivity);
  // The lookup section registers its refetch upward so pull-to-refresh
  // can fan out to both queries without re-rendering this screen.
  const lookupRefetchRef = useRef<(() => void) | null>(null);
  const [lookupRefreshState, setLookupRefreshState] = useState<{
    present: boolean;
    fetching: boolean;
  }>({ present: false, fetching: false });
  const registerLookupRefetch = useCallback((fn: (() => void) | null) => {
    lookupRefetchRef.current = fn;
  }, []);
  const reportLookupRefreshState = useCallback((present: boolean, fetching: boolean) => {
    setLookupRefreshState((prev) =>
      prev.present === present && prev.fetching === fetching ? prev : { present, fetching }
    );
  }, []);
  const canRefresh = connected && (canReadActivity || lookupRefreshState.present);
  // Server Retry-After wait; the handler re-checks in code because iOS
  // strips the native disabled state.
  const refreshDisabledUntil = activityQuery.error
    ? toApiError(activityQuery.error).retryAfterUntil
    : undefined;
  const noKeyCopy =
    credentialStatus === 'invalid'
      ? 'OpenRouter did not accept the stored key. Connect a different key to look up a request; the 30-day rollup needs a Management key.'
      : 'Connect a key to look up a request. Reading the 30-day rollup needs a Management key.';
  const rollupSection = (
    <RollupSection key="rollup" query={activityQuery} enabled={canReadActivity} />
  );
  const lookupSection = (
    <LookupSection
      key="lookup"
      onRegisterRefetch={registerLookupRefetch}
      onRefreshStateChange={reportLookupRefreshState}
    />
  );

  return (
    <Screen
      testID="activity-screen"
      refreshDisabledUntil={refreshDisabledUntil}
      onRefresh={
        canRefresh
          ? () => {
              const waiting =
                refreshDisabledUntil !== undefined && Date.now() < refreshDisabledUntil;
              if (canReadActivity && !waiting) void activityQuery.refetch();
              if (lookupRefreshState.present) lookupRefetchRef.current?.();
            }
          : undefined
      }
      refreshing={
        canRefresh &&
        ((canReadActivity && activityQuery.isFetching && !activityQuery.isPending) ||
          (lookupRefreshState.present && lookupRefreshState.fetching))
      }
      // 0 means never loaded; `formatLastUpdated` would mislabel it.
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

      {/* The checking+error retry branch precedes the skeleton branch,
          so a retained error shows its retry rather than a skeleton. */}
      <CredentialSettleAnnouncer
        pending={!connected && (credentialPending || credentialStatus === 'checking')}
        copy={
          !connected && credentialStatus !== 'checking' && !credentialPending
            ? `${credentialStatus === 'invalid' ? NO_KEY_HEADLINES.invalid : NO_KEY_HEADLINES.disconnected}. ${noKeyCopy}`
            : null
        }
      />
      {!connected && credentialStatus === 'checking' && credentialError ? (
        <CredentialCheckingError error={credentialError} onRetry={() => void verifyCredential()} />
      ) : !connected && (credentialPending || credentialStatus === 'checking') ? (
        <SkeletonList rows={4} />
      ) : connected ? (
        // Management keys lead with the rollup; regular keys lead with the lookup.
        canReadActivity ? (
          <>
            {rollupSection}
            {lookupSection}
          </>
        ) : (
          <>
            {lookupSection}
            {rollupSection}
          </>
        )
      ) : (
        <NoKeyState
          headline={
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
          }
          copy={noKeyCopy}
          primaryAction={
            <Button label="Connect a key" block onPress={() => router.push('/connect')} />
          }
        />
      )}

      <Text variant="micro" tone="tertiary">
        Sources: GET /api/v1/activity (30 completed UTC days, one row per day × model × endpoint)
        and GET /api/v1/generation?id= (one record; there is no list endpoint). Account responses
        are held in memory for this session only, not saved to device; totals are summed from the
        responses.
      </Text>
    </Screen>
  );
}

/** Leaf owning the `isRevalidating` subscription so probes re-render only this card. */
function CredentialCheckingError({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  const busy = useCredentialStore((s) => s.isRevalidating);
  return <ErrorState announceOnMount error={error} onRetry={onRetry} busy={busy} />;
}

/* ---------------------------------------------------------------- lookup -- */

// Generation-id extraction lives in `./activity-generation-id`.

const NO_ID_ERROR =
  'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.';
const API_KEY_PASTED_ERROR =
  'That looks like an API key, not a generation id — nothing was pasted. Paste the gen-… id exactly as in the response header or Logs dashboard.';
const API_KEY_LOOKUP_ERROR =
  'That looks like an API key, not a generation id — nothing was looked up. Paste the gen-… id exactly as in the response header or Logs dashboard.';
const tooLongError = () =>
  `That gen-… id is longer than a generation id can be (max ${GENERATION_ID_MAX_LENGTH} characters). Paste the complete id exactly as in the response header or Logs dashboard.`;

const PASTE_SLOT_MIN_WIDTH = 64;

/**
 * Fetches the generation first and navigates only on success,
 * so a bad id errors here rather than on the detail screen.
 */
const LookupSection = memo(function LookupSection({
  onRegisterRefetch,
  onRefreshStateChange,
}: {
  onRegisterRefetch?: (fn: (() => void) | null) => void;
  onRefreshStateChange?: (present: boolean, fetching: boolean) => void;
} = {}) {
  const theme = useTheme();
  const router = useRouter();
  const online = useIsOnline();
  const isFocused = useIsFocused();
  const isFocusedRef = useRef(isFocused);
  const inputRef = useRef<TextInput>(null);
  useEffect(() => {
    isFocusedRef.current = isFocused;
  }, [isFocused]);

  const epoch = useCredentialEpoch();
  const prevEpochRef = useRef(epoch);
  const [input, setInput] = useState('');
  const [lookup, setLookup] = useState<string | null>(null);
  // Submitted under this epoch; the gate below disables the query on the
  // first new-epoch render, before cleanup can clear `lookup`.
  const [lookupEpoch, setLookupEpoch] = useState(epoch);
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
  useEffect(() => {
    if (prevEpochRef.current === epoch) return;
    prevEpochRef.current = epoch;
    // Same-tier replacement bumps the epoch while staying mounted; clear
    // the submitted lookup (typed input survives) so it cannot re-key
    // and auto-navigate under the new credential.
    submitTokenRef.current += 1;
    navigated.current = null;
    lookupRef.current = null;
    setLookup(null);
  }, [epoch]);

  const query = useGeneration(lookupEpoch === epoch ? lookup : null);
  const { refetch } = query;
  const isFetching = query.isFetching;

  // Retry-After deadline captured by the registered pull-to-refresh fn.
  const lookupRetryAfterUntil = query.isError ? toApiError(query.error).retryAfterUntil : undefined;
  useEffect(() => {
    if (!onRegisterRefetch) return;
    const fn = () => {
      // In-handler gate: iOS strips the native disabled state.
      if (lookupRetryAfterUntil !== undefined && Date.now() < lookupRetryAfterUntil) return;
      void refetch();
    };
    onRegisterRefetch(fn);
    return () => onRegisterRefetch(null);
  }, [onRegisterRefetch, refetch, lookupRetryAfterUntil]);
  useEffect(() => {
    // `!isPending`: the button spinner already answers a first lookup.
    onRefreshStateChange?.(lookup !== null, query.isFetching && !query.isPending);
  }, [onRefreshStateChange, lookup, query.isFetching, query.isPending]);

  const open = useCallback(
    (id: string, data: { id?: string | null } | undefined) => {
      if (!isFocusedRef.current) return;
      // Sole owner of the navigated latch: set only when pushing, so a
      // blur-delivered lookup is not consumed early and refocus
      // cannot push a second copy.
      if (navigated.current === id) return;
      navigated.current = id;
      // Trust the returned id only if it is itself a valid generation id.
      const serverId = validGenerationId(data?.id) ?? id;
      router.push({ pathname: '/generation/[id]', params: { id: serverId } });
    },
    [router]
  );

  // One change path for typing/Paste/Clear: editing away from the
  // submitted id clears that lookup, so its error can't sit under new text.
  const handleChange = useCallback(
    (text: string) => {
      submitTokenRef.current += 1;
      // Bulk insertions are extracted now so a pasted URL/prose/key is
      // never stored verbatim; single-keystroke typing is stored as typed.
      const isBulkInsert = text.length - input.length > 1;
      // Credential shape checked on every change: a selection-replacing
      // paste has delta ≤ 1 and would otherwise slip through verbatim.
      const credentialLike = looksLikeCredential(text);
      const isSuspicious =
        isBulkInsert || credentialLike || text.length > GENERATION_ID_MAX_LENGTH || /\s/.test(text);
      if (isSuspicious) {
        const extractedNow = extractGenerationId(text);
        if (extractedNow) {
          // Retain only the extracted tail, never surrounding text.
          if (extractedNow.length > GENERATION_ID_MAX_LENGTH || extractedNow !== text) {
            setInput(extractedNow);
            setFormatError(null);
            if (lookup && extractedNow.trim() !== lookup) setLookup(null);
            return;
          }
          // Extracted id is exactly the text: fall through to plain store.
        } else if (credentialLike) {
          // Clear without echoing the secret; TextField announces the error.
          setInput('');
          setFormatError(API_KEY_PASTED_ERROR);
          setLookup(null);
          return;
        } else if (isBulkInsert) {
          // A bulk paste with no gen-id has no business in this field.
          setInput('');
          setFormatError(NO_ID_ERROR);
          setLookup(null);
          return;
        }
      }
      setInput(text);
      setFormatError(null);
      if (lookup && text.trim() !== lookup) setLookup(null);
    },
    [input, lookup]
  );

  const clearInput = useCallback(() => {
    submitTokenRef.current += 1;
    setInput('');
    setFormatError(null);
    setLookup(null);
    navigated.current = null;
    inputRef.current?.focus();
  }, []);

  const pasteFromClipboard = useCallback(() => {
    const tokenAtStart = submitTokenRef.current;
    void (async () => {
      try {
        const text = await Clipboard.getStringAsync();
        if (!mountedRef.current || submitTokenRef.current !== tokenAtStart) return;
        const slice = (text ?? '').slice(0, 4096);
        if (!slice) {
          setFormatError('Clipboard is empty or unavailable — type the gen-… id manually.');
          return;
        }
        const extracted = extractGenerationId(slice);
        if (!extracted) {
          setFormatError(NO_ID_ERROR);
          return;
        }
        if (looksLikeCredential(extracted)) {
          setFormatError(API_KEY_PASTED_ERROR);
          return;
        }
        if (extracted.length > GENERATION_ID_MAX_LENGTH) {
          setFormatError(tooLongError());
          return;
        }
        handleChange(extracted);
        // Paste swaps to Clear once non-empty; refocus like clearInput.
        announce('Generation ID pasted — press Open request');
        inputRef.current?.focus();
      } catch {
        if (!mountedRef.current || submitTokenRef.current !== tokenAtStart) return;
        setFormatError('Clipboard is empty or unavailable — type the gen-… id manually.');
      }
    })();
  }, [handleChange]);

  const submit = useCallback(() => {
    // Extract the `gen-…` tail first; the field is rewritten to match.
    const extracted = extractGenerationId(input);
    if (!extracted) {
      setFormatError(NO_ID_ERROR);
      return;
    }
    if (looksLikeCredential(extracted)) {
      setFormatError(API_KEY_LOOKUP_ERROR);
      return;
    }
    if (extracted.length > GENERATION_ID_MAX_LENGTH) {
      setFormatError(tooLongError());
      return;
    }
    setFormatError(null);
    if (extracted !== input) setInput(extracted);
    // Same-id re-press changes no state, so it re-reads via refetch and
    // navigates from that answer. Skipped mid-flight (Return key reaches
    // here too); the token/latch reset sits below that guard.
    if (extracted === lookup) {
      if (isFetching || query.fetchStatus === 'paused') return;
      navigated.current = null;
      submitTokenRef.current += 1;
      const token = submitTokenRef.current;
      const id = extracted;
      void refetch().then((result) => {
        if (!mountedRef.current || submitTokenRef.current !== token || lookupRef.current !== id)
          return;
        if (result.isSuccess) open(id, result.data);
      });
      return;
    }
    navigated.current = null;
    submitTokenRef.current += 1;
    setLookupEpoch(epoch);
    setLookup(extracted);
  }, [input, isFetching, lookup, open, refetch, query.fetchStatus, epoch]);

  useEffect(() => {
    if (!lookup || !query.isSuccess) return;
    // `open` owns the latch; leaving it unconsumed while blurred lets
    // refocus deliver the navigation exactly once.
    if (!isFocused) return;
    open(lookup, query.data);
  }, [lookup, open, query.isSuccess, query.data, isFocused]);

  return (
    <View>
      <SectionHeader title="Look up a request" />
      <Surface level="base" padding={theme.spacing.lg}>
        <Text variant="caption" tone="secondary">
          Enter a gen-… id — from a completion response or header, or the Logs dashboard.
        </Text>
        <Disclosure title="Where the id appears">
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
            The id is in the `id` field of the completion response body and in the X-Generation-Id
            response header, whether the response was streamed or not. In a stream it repeats on
            every chunk. It is also shown for each request in the Logs dashboard.
          </Text>
        </Disclosure>

        <TextField
          accessibilityLabel="Generation ID"
          mono
          inputRef={inputRef}
          maxLength={4096}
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
            // Fixed-width slot so the Paste/Clear swap can't resize the input.
            <View
              style={{
                minWidth: PASTE_SLOT_MIN_WIDTH,
                flexDirection: 'row',
                justifyContent: 'flex-end',
                alignItems: 'center',
              }}
            >
              {input.length > 0 ? (
                <IconButton label="Clear generation ID" size={36} onPress={clearInput}>
                  <Icon name="close" size={16} tone="tertiary" />
                </IconButton>
              ) : (
                <Button
                  label="Paste"
                  variant="ghost"
                  size="sm"
                  onPress={pasteFromClipboard}
                  accessibilityHint="Paste a generation id from the clipboard"
                />
              )}
            </View>
          }
          style={{ marginTop: theme.spacing.md }}
        />

        {/* One CTA per state: a retryable error's ErrorState owns the retry. */}
        <View style={{ marginTop: theme.spacing.md }}>
          <Button
            label="Open request"
            block
            disabled={
              input.trim().length === 0 ||
              (lookup !== null && query.isError && toApiError(query.error).retryable) ||
              (lookup !== null && query.fetchStatus === 'paused')
            }
            loading={query.isFetching}
            onPress={submit}
            accessibilityHint="Fetches the request from OpenRouter, then opens its detail page"
          />
        </View>

        {lookup && query.isError
          ? (() => {
              const rawError = toApiError(query.error);
              // Both key classes can read GET /generation, so suppress the
              // Management-key remedy and rebuild as a plain forbidden.
              const displayError =
                rawError.kind === 'forbidden_management_key'
                  ? new ApiError({
                      kind: 'forbidden',
                      status: rawError.status,
                      code: rawError.code,
                      message: 'This key cannot see this request.',
                      remedy: null,
                      remedyUrl: null,
                      retryable: rawError.retryable,
                      retryAfterUntil: rawError.retryAfterUntil,
                    })
                  : rawError;
              const microcopy =
                rawError.kind === 'bad_request'
                  ? 'Nothing was opened. OpenRouter rejected the request — check the id was copied exactly and try again.'
                  : ['not_found', 'forbidden', 'forbidden_management_key', 'unauthorized'].includes(
                        rawError.kind
                      )
                    ? 'Nothing was opened. The id was not found, or this key cannot see it.'
                    : 'Nothing was opened.';
              return (
                <View style={{ marginTop: theme.spacing.lg }}>
                  <ErrorState
                    announceOnMount
                    compact
                    align="start"
                    error={displayError}
                    onRetry={() => void query.refetch()}
                    busy={query.isFetching}
                    paused={query.fetchStatus === 'paused'}
                  />
                  <Text variant="micro" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
                    {microcopy}
                  </Text>
                </View>
              );
            })()
          : null}

        {/* Offline submit: paused, not failed; say so. */}
        {(() => {
          const waiting =
            lookup !== null &&
            lookupEpoch === epoch &&
            (isOfflinePending(query.isPending, query.fetchStatus, online) ||
              query.fetchStatus === 'paused');
          return (
            <>
              {/* Pre-mounted empty live region, filled on the transition. */}
              <Text
                accessibilityLiveRegion="polite"
                testID="activity-lookup-waiting-live-region"
                style={{
                  position: 'absolute',
                  width: 1,
                  height: 1,
                  left: -9999,
                  top: 0,
                  opacity: 0,
                  overflow: 'hidden',
                }}
              >
                {waiting
                  ? 'Waiting for connection — the lookup runs when you are back online.'
                  : ''}
              </Text>
              {waiting ? (
                <Text
                  variant="caption"
                  tone="secondary"
                  center
                  style={{ marginTop: theme.spacing.lg }}
                >
                  Waiting for connection — the lookup runs when you are back online.
                </Text>
              ) : null}
            </>
          );
        })()}

        <View
          style={{
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: theme.spacing.xs,
            marginTop: theme.spacing.lg,
          }}
        >
          <Text variant="micro" tone="tertiary">
            Looking for an id you do not have? It is in every row of the Logs dashboard.
          </Text>
          {/* 44pt min height: InlineLink's own 44pt box is web-only. */}
          <InlineLink
            role="link"
            label="Open the logs"
            accessibilityHint="Opens openrouter.ai in your browser"
            style={{ minHeight: 44, justifyContent: 'center' }}
            onPress={() => void openExternalOrSay(LOGS_URL, announce, 'openrouter.ai/logs')}
          />
        </View>
      </Surface>
    </View>
  );
});

/* ---------------------------------------------------------------- rollup -- */

// Bars before `toRanked` folds the remainder; the folded row must survive
// to the renderer or shares stop adding up to 100%.
const ROLLUP_BAR_LIMIT = 8;

/** Zero-spend re-valuation: primary column becomes tokens (fallback requests). */
function revalueActivityBars(bars: readonly RankedItem[]): {
  items: RankedItem[];
  metric: 'tokens' | 'requests' | null;
} {
  if (bars.length === 0 || bars[0]?.hasShare !== false) return { items: [...bars], metric: null };
  if (!bars.every((i) => i.value === 0)) return { items: [...bars], metric: null };
  const tokenTotal = bars.reduce((sum, i) => sum + i.tokens, 0);
  const metric = tokenTotal > 0 ? 'tokens' : 'requests';
  return {
    items: bars.map((i) => ({ ...i, value: metric === 'tokens' ? i.tokens : i.requestCount })),
    metric,
  };
}
const ROLLUP_WINDOW = 'over the last 30 completed days';

// Local sums use `saturatedAdd` so max-magnitude rows can't overflow to a dash.

interface DayBucket {
  date: string;
  cost: number;
  requests: number;
  tokens: number;
  rowCount: number;
  /** Every row reported `usage` (a folded null is not a measured $0). */
  costReported: boolean;
  /** Every row reported both token counts (a folded null is not 0). */
  tokensReported: boolean;
}

/**
 * Pending skeleton as a leaf owning the font-scale subscription, so
 * resize-only changes re-render only this subtree. Headings stay outside
 * the pulse (a pulse swallows heading roles); only the hero pulses.
 */
const RollupPendingSkeleton = memo(function RollupPendingSkeleton() {
  const theme = useTheme();
  const overlineLineHeight = useScaledLineHeight(theme.type.overline.lineHeight);
  const displayLineHeight = useScaledLineHeight(theme.type.display.lineHeight);
  const captionLineHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const title2LineHeight = useScaledLineHeight(theme.type.title2.lineHeight);
  const microLineHeight = useScaledLineHeight(theme.type.micro.lineHeight);
  const bodyLineHeight = useScaledLineHeight(theme.type.body.lineHeight);
  return (
    <Section gap={theme.spacing.xl}>
      <View>
        <SectionHeader title="Last 30 completed days" />
        <SkeletonPulse>
          <Surface level="base" padding={theme.spacing.lg}>
            <Skeleton width={56} height={overlineLineHeight} />
            <Skeleton width="38%" height={displayLineHeight} />
            <Skeleton
              width="52%"
              height={captionLineHeight}
              style={{ marginTop: theme.spacing.xxs }}
            />
            <View
              style={{
                flexDirection: 'row',
                flexWrap: 'wrap',
                marginTop: theme.spacing.lg,
              }}
            >
              {[0, 1, 2, 3].map((i) => (
                <View
                  key={i}
                  style={{
                    width: '50%',
                    paddingRight: i % 2 === 0 ? theme.spacing.sm : 0,
                    paddingBottom: i < 2 ? theme.spacing.lg : 0,
                  }}
                >
                  <Skeleton width={56} height={overlineLineHeight} />
                  <Skeleton width={84} height={title2LineHeight} style={{ marginTop: 6 }} />
                  <Skeleton
                    width="72%"
                    height={captionLineHeight}
                    style={{ marginTop: theme.spacing.xxs }}
                  />
                </View>
              ))}
            </View>
            <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.xxs }}>
              <Skeleton width="100%" height={microLineHeight} />
              <Skeleton width="86%" height={microLineHeight} />
              <Skeleton width="58%" height={microLineHeight} />
            </View>
          </Surface>
        </SkeletonPulse>
      </View>
      <View>
        <SectionHeader title="By day" />
        <RowGroup density="comfortable">
          {[0, 1, 2, 3].map((i) => (
            <View
              key={i}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: theme.spacing.md,
                paddingHorizontal: theme.spacing.lg,
                paddingVertical: theme.spacing.sm,
                minHeight: 44,
              }}
            >
              <View style={{ flex: 1 }}>
                <Skeleton width="36%" height={bodyLineHeight} />
                <Skeleton
                  width="48%"
                  height={captionLineHeight}
                  style={{ marginTop: theme.spacing.xxs }}
                />
              </View>
              <Skeleton width={56} height={bodyLineHeight} />
            </View>
          ))}
        </RowGroup>
      </View>
    </Section>
  );
});

type RevaluedMetric = 'tokens' | 'requests' | null;

function rankedFormatValue(metric: RevaluedMetric, value: number): string {
  if (metric === 'tokens') return `${formatTokens(value)} ${value === 1 ? 'token' : 'tokens'}`;
  if (metric === 'requests')
    return `${formatInteger(value)} ${value === 1 ? 'request' : 'requests'}`;
  return formatMoney(value);
}

function rankedFormatDetail(metric: RevaluedMetric, item: RankedItem): string | undefined {
  if (!metric) return item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined;
  if (metric === 'requests') return undefined;
  return item.requestCount > 0 ? `${formatInteger(item.requestCount)} req` : undefined;
}

function RollupSectionImpl({
  enabled,
  query,
}: {
  enabled: boolean;
  query: ReturnType<typeof useActivity>;
}) {
  const theme = useTheme();
  const router = useRouter();
  const online = useIsOnline();
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  // Single `useProviderIconsWithMeta` observer for icons + stamp; the
  // former two-observer pair registered two tab-return refetches that raced.
  const { icons: providerIcons, dataUpdatedAt: providerIconsUpdatedAt } =
    useProviderIconsWithMeta(enabled);

  const rows = useMemo<ActivityItem[]>(() => query.data ?? [], [query.data]);
  const summary = useMemo(() => summarizeActivity(rows), [rows]);

  // EmptyState has no live region, so announce the empty verdict on the
  // pending-to-settled edge only; mounted settled never announces.
  const wasPendingRef = useRef(query.isPending);
  const settledEmpty = summary.isEmpty && query.data !== undefined;
  const emptyIsStale = query.isError || query.fetchStatus === 'paused';
  useEffect(() => {
    // Don't advance the ref while inactive, so it speaks once on return.
    if (!tabFocused || !appActive) return;
    const wasPending = wasPendingRef.current;
    wasPendingRef.current = query.isPending;
    if (wasPending && !query.isPending && settledEmpty) {
      announce(
        emptyIsStale
          ? "No activity in the last 30 days. This is the last loaded result, and it may be out of date. Covers the last 30 completed UTC days — today's requests show up tomorrow."
          : "No activity in the last 30 days. Covers the last 30 completed UTC days — today's requests show up tomorrow."
      );
    }
  }, [tabFocused, appActive, query.isPending, settledEmpty, emptyIsStale]);
  const modelDisplay = useMemo(() => revalueActivityBars(summary.topModels), [summary.topModels]);
  const providerDisplay = useMemo(
    () => revalueActivityBars(summary.topProviders),
    [summary.topProviders]
  );

  // Strict spend-free gate from the rows: `summarizeActivity` folds nulls
  // to 0 and nets refunds, so only every-row-reported-zero counts as free.
  const { everyUsageReportedZero, everyByokReportedZero, anyUsageUnreported, anyByokUnreported } =
    useMemo(
      () => ({
        everyUsageReportedZero: rows.length > 0 && rows.every((row) => row.usage === 0),
        everyByokReportedZero:
          rows.length > 0 && rows.every((row) => row.byok_usage_inference === 0),
        anyUsageUnreported: rows.some((row) => row.usage == null),
        anyByokUnreported: rows.some((row) => row.byok_usage_inference == null),
      }),
      [rows]
    );
  const activitySpendFree = summary.requests > 0 && everyUsageReportedZero && everyByokReportedZero;

  /** One summed row per UTC day: real aggregated data, never per-request. */
  const days = useMemo<DayBucket[]>(() => {
    const byDate = new Map<string, DayBucket>();
    for (const row of rows) {
      // Non-calendar dates bucket with the undated rows, not as own days.
      const date = validCalendarDay(row.date) ?? 'unknown';
      const bucket = byDate.get(date) ?? {
        date,
        cost: 0,
        requests: 0,
        tokens: 0,
        rowCount: 0,
        costReported: true,
        tokensReported: true,
      };
      bucket.rowCount += 1;
      if (row.usage == null) bucket.costReported = false;
      if (row.prompt_tokens == null || row.completion_tokens == null) bucket.tokensReported = false;
      bucket.cost = saturatedAdd(bucket.cost, row.usage ?? 0);
      bucket.requests = saturatedAdd(bucket.requests, row.requests ?? 0);
      bucket.tokens = saturatedAdd(
        bucket.tokens,
        saturatedAdd(row.prompt_tokens ?? 0, row.completion_tokens ?? 0)
      );
      byDate.set(date, bucket);
    }
    return [...byDate.values()].sort((a, b) => {
      // Undated rows sort last, not above every real date.
      if (a.date === 'unknown') return 1;
      if (b.date === 'unknown') return -1;
      return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
    });
  }, [rows]);

  /** Dated days only, so the header count matches what the list calls days. */
  const datedDays = useMemo(() => days.filter((day) => day.date !== 'unknown'), [days]);
  const undatedRowCount = days.find((day) => day.date === 'unknown')?.rowCount ?? 0;

  // Free-only windows re-value By day onto traffic (tokens, else requests),
  // chosen once for the whole column so rows stay comparable.
  const freeDayMetric: 'tokens' | 'requests' | null = activitySpendFree
    ? summary.hasTokens && summary.promptTokens + summary.completionTokens > 0
      ? 'tokens'
      : 'requests'
    : null;

  const openModel = useCallback(
    (item: RankedItem) => {
      const id = item.key.trim();
      // Shared predicate: excludes folded sentinels and ids whose encoding
      // would throw in the router.
      if (!isPressableModelKey(id)) return;
      router.push({ pathname: '/model/[id]', params: { id } });
    },
    [router]
  );

  // Stable callbacks (RankedBars memoizes on their identity); re-valued
  // rows carry their unit since pressable rows suppress the summary.
  const modelFormatValue = useCallback(
    (value: number) => rankedFormatValue(modelDisplay.metric, value),
    [modelDisplay.metric]
  );
  const modelFormatDetail = useCallback(
    (item: RankedItem) => rankedFormatDetail(modelDisplay.metric, item),
    [modelDisplay.metric]
  );
  // No focus/online props: each logo subscribes itself, so flips
  // re-render only logo leaves. The stamp rides as `retryKey` so a
  // refetch returning the same URLs re-enables failed URIs.
  const renderModelLeading = useCallback(
    (item: RankedItem) => {
      const id = item.key.trim();
      if (id === '__other__' || id === 'unknown' || !id.includes('/')) {
        return <View style={{ width: 20, height: 20 }} />;
      }
      return (
        <VendorLogo
          vendor={id.split('/')[0] ?? id}
          size={20}
          icons={providerIcons}
          retryKey={providerIconsUpdatedAt}
          transitionMs={0}
        />
      );
    },
    [providerIcons, providerIconsUpdatedAt]
  );
  // Same 20pt leading slot as the model list keeps label columns aligned.
  const renderProviderLeading = useCallback(() => <View style={{ width: 20, height: 20 }} />, []);
  const isModelPressable = useCallback(
    (item: RankedItem) => isPressableModelKey(item.key.trim()),
    []
  );
  const providerFormatValue = useCallback(
    (value: number) => rankedFormatValue(providerDisplay.metric, value),
    [providerDisplay.metric]
  );
  const providerFormatDetail = useCallback(
    (item: RankedItem) => rankedFormatDetail(providerDisplay.metric, item),
    [providerDisplay.metric]
  );

  if (!enabled) {
    return <ManagementGate capability="activity.rollup" />;
  }

  // Paused-pending has no error; name the offline state, don't skeleton forever.
  if (isOfflinePending(query.isPending, query.fetchStatus, online)) {
    return (
      <ErrorState
        announceOnMount
        error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
        paused={query.fetchStatus === 'paused'}
      />
    );
  }

  if (query.isPending) {
    return <RollupPendingSkeleton />;
  }

  if (query.isError && query.data === undefined) {
    return (
      <ErrorState
        announceOnMount
        error={toApiError(query.error)}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
        paused={query.fetchStatus === 'paused'}
      />
    );
  }

  // Only a settled read may claim an empty window.
  if (summary.isEmpty && query.data !== undefined) {
    return (
      <View style={{ gap: theme.spacing.md }}>
        <FreshnessNote timestamp={query.dataUpdatedAt || null} suffix="" />
        {query.isError ? (
          <PartialNotice
            announceOnMount
            failedCount={1}
            noun="refresh"
            onRetry={() => void query.refetch()}
            paused={query.fetchStatus === 'paused'}
            busy={query.isFetching}
            disabledUntil={toApiError(query.error).retryAfterUntil}
          />
        ) : query.fetchStatus === 'paused' ? (
          <Text variant="caption" tone="secondary">
            Offline — showing the last loaded result.
          </Text>
        ) : null}
        <EmptyState
          title="No activity in the last 30 days"
          body={
            query.isError || query.fetchStatus === 'paused'
              ? "This is the last loaded result, and it may be out of date. Covers the last 30 completed UTC days — today's requests show up tomorrow."
              : "Covers the last 30 completed UTC days — today's requests show up tomorrow."
          }
          // One retry per state: PartialNotice owns it on failed refresh.
          action={
            query.isError ? undefined : (
              <Button
                label="Check again"
                variant="secondary"
                loading={query.isFetching}
                disabled={query.fetchStatus === 'paused'}
                onPress={() => void query.refetch()}
              />
            )
          }
        />
      </View>
    );
  }

  const cellStyleTopLeft = {
    width: '50%' as const,
    paddingBottom: theme.spacing.lg,
    paddingRight: theme.spacing.sm,
  };
  const cellStyleTopRight = { width: '50%' as const, paddingBottom: theme.spacing.lg };
  const cellStyleBottomLeft = { width: '50%' as const, paddingRight: theme.spacing.sm };

  return (
    <Section gap={theme.spacing.xl}>
      {query.isError && query.data !== undefined ? (
        <PartialNotice
          announceOnMount
          failedCount={1}
          noun="refresh"
          onRetry={() => void query.refetch()}
          paused={query.fetchStatus === 'paused'}
          busy={query.isFetching}
          disabledUntil={toApiError(query.error).retryAfterUntil}
        />
      ) : query.fetchStatus === 'paused' ? (
        <Text variant="caption" tone="secondary">
          Offline — showing the last loaded result.
        </Text>
      ) : null}
      {/* No `error` prop here: PartialNotice owns the failed refresh. */}
      <View>
        <SectionHeader
          title="Last 30 completed days"
          action={<FreshnessNote timestamp={query.dataUpdatedAt || null} suffix="" />}
        />
        <Surface level="base" padding={theme.spacing.lg}>
          {/* Spend featured full-width alone; four stats tile a 2x2 below. */}
          {activitySpendFree ? (
            // Free-only: tokens (fallback requests) hero; zero spend in words.
            <View testID="activity-spend-stat" style={{ width: '100%' }}>
              {summary.totalTokens !== null && summary.totalTokens > 0 ? (
                <>
                  <Text variant="overline" tone="tertiary">
                    Tokens
                  </Text>
                  <Text
                    variant="display"
                    accessibilityLabel={`${formatInteger(summary.totalTokens)} ${summary.totalTokens === 1 ? 'token' : 'tokens'}`}
                  >
                    {formatTokens(summary.totalTokens)}
                  </Text>
                </>
              ) : (
                <>
                  <Text variant="overline" tone="tertiary">
                    Requests
                  </Text>
                  <Text
                    variant="display"
                    accessibilityLabel={`${formatInteger(summary.requests)} ${summary.requests === 1 ? 'request' : 'requests'}`}
                  >
                    {formatInteger(summary.requests)}
                  </Text>
                </>
              )}
              <Text variant="captionStrong" tone="secondary">
                All requests free in this window
              </Text>
              <Text variant="caption" tone="tertiary">
                {`${formatInteger(summary.requests)} ${summary.requests === 1 ? 'request' : 'requests'} · ${formatMoney(0)} spend`}
              </Text>
            </View>
          ) : (
            // Unreported/mixed usage must not print a fabricated $0.00 or
            // pass a reported-rows subtotal off as the window total.
            <View testID="activity-spend-stat" style={{ width: '100%' }}>
              <Text variant="overline" tone="tertiary">
                Spend
              </Text>
              {summary.totalCost === 0 && anyUsageUnreported ? (
                <MoneyDisplay amount={null} caption="OpenRouter credit spend not reported" />
              ) : anyUsageUnreported ? (
                <MoneyDisplay
                  amount={summary.totalCost}
                  caption="OpenRouter credit spend on reported rows only — not reported for every row"
                />
              ) : summary.requests > 0 && summary.totalCost === 0 && everyUsageReportedZero ? (
                <MoneyDisplay amount={0} caption="No OpenRouter credit spend" />
              ) : (
                <MoneyDisplay amount={summary.totalCost} caption="OpenRouter credit spend only" />
              )}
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
              style={cellStyleTopLeft}
              label="Requests"
              value={formatInteger(summary.requests)}
              detail="All endpoints"
              reserveValueLines
              detailLines={4}
            />
            <StatGridItem
              style={cellStyleTopRight}
              label="Tokens"
              value={summary.totalTokens !== null ? formatTokens(summary.totalTokens) : '—'}
              reserveValueLines
              detailLines={4}
              detail={
                summary.totalTokens !== null
                  ? summary.hasReasoning
                    ? `${formatTokens(summary.reasoningTokens)} reasoning token${summary.reasoningTokens === 1 ? '' : 's'}`
                    : 'Reasoning not reported'
                  : 'Token counts not reported'
              }
            />
            <StatGridItem
              style={cellStyleBottomLeft}
              label="Active days"
              value={`${summary.activeDays}/30`}
              detail="Days with at least one request"
              reserveLabelLines
              reserveValueLines
              detailLines={4}
            />
            <StatGridItem
              style={{ width: '50%' as const }}
              label="Cost per request"
              reserveLabelLines
              reserveValueLines
              detailLines={4}
              value={formatMoney(anyUsageUnreported ? null : summary.costPerRequest)}
              detail={
                anyUsageUnreported
                  ? 'Spend not reported'
                  : summary.tokensPerRequest === null
                    ? summary.requests === 0
                      ? 'No requests to average over'
                      : 'Token counts not reported'
                    : `with ${formatTokens(summary.tokensPerRequest)} token${summary.tokensPerRequest === 1 ? '' : 's'}`
              }
            />
          </View>

          {/*
           * BYOK spend (`byok_usage_inference`) is billed to the provider,
           * a separate ledger from credit `usage`: a divided full-width row
           * below the grid, never a grid cell. detailLines=6 keeps the
           * "estimated at market rates" tail at large type sizes.
           */}
          {summary.byokCost > 0 ? (
            <View
              style={{
                borderTopWidth: theme.hairline,
                borderColor: theme.colors.separator,
                paddingTop: theme.spacing.md,
                marginTop: theme.spacing.lg,
              }}
            >
              <Stat
                label="BYOK spend"
                value={formatMoney(summary.byokCost)}
                detail={
                  anyByokUnreported
                    ? 'Billed to your provider, not OpenRouter · not reported for every row — reported rows only · estimated at market rates'
                    : 'Billed to your provider, not OpenRouter · estimated at market rates'
                }
                detailLines={6}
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
                ? // Name each ledger's incompleteness separately; the combined
                  // figure sums the two reported subtotals (saturated).
                  anyUsageUnreported && anyByokUnreported
                  ? `Spend above is OpenRouter credit only and may be incomplete: some rows did not report credit spend. BYOK spend is also incomplete: some rows did not report BYOK spend. Combined across both ledgers (BYOK estimated at market rates) the sum of the two reported subtotals is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                  : anyUsageUnreported
                    ? `Spend above is OpenRouter credit only and may be incomplete: some rows did not report credit spend. Combined across both ledgers (BYOK estimated at market rates) the sum of the two reported subtotals is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                    : anyByokUnreported
                      ? `Spend above is OpenRouter credit only. BYOK spend is incomplete: some rows did not report BYOK spend. Combined across both ledgers (BYOK estimated at market rates) the sum of the two reported subtotals is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                      : `Spend above is OpenRouter credit only. Combined across both ledgers (BYOK estimated at market rates) it is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                : null,
              // Zero means unreported sentinel; omit that half of the clause.
              summary.distinctModels > 0 && summary.distinctProviders > 0
                ? `${summary.distinctModels} ${summary.distinctModels === 1 ? 'model' : 'models'} across ${summary.distinctProviders} ${summary.distinctProviders === 1 ? 'provider' : 'providers'} ran in the window.`
                : summary.distinctModels > 0
                  ? `${summary.distinctModels} ${summary.distinctModels === 1 ? 'model' : 'models'} ran in the window.`
                  : summary.distinctProviders > 0
                    ? `${summary.distinctProviders} ${summary.distinctProviders === 1 ? 'provider' : 'providers'} served the window.`
                    : null,
            ]
              .filter(Boolean)
              .join(' ')}
          </Text>
        </Surface>
      </View>

      <View>
        <SectionHeader
          title="By day"
          action={
            <Text variant="micro" tone="tertiary" tabular>
              {`${datedDays.length} ${datedDays.length === 1 ? 'day' : 'days'}${
                undatedRowCount > 0
                  ? ` · ${undatedRowCount} undated ${undatedRowCount === 1 ? 'row' : 'rows'}`
                  : ''
              }`}
            </Text>
          }
        />
        <RowGroup density="comfortable">
          {days.map((day) => (
            <DayRow
              key={day.date}
              date={day.date}
              cost={day.cost}
              costReported={day.costReported}
              requests={day.requests}
              tokens={day.tokens}
              tokensReported={day.tokensReported}
              rowCount={day.rowCount}
              freeDayMetric={freeDayMetric}
            />
          ))}
        </RowGroup>
      </View>

      <View>
        <SectionHeader
          title={`${modelDisplay.metric === 'tokens' ? 'Tokens' : modelDisplay.metric === 'requests' ? 'Requests' : 'Spend'} by model`}
          scope="30D"
          spokenScope="Last 30 days"
        />
        {modelDisplay.metric ? (
          <Text variant="caption" tone="tertiary" style={{ marginBottom: theme.spacing.xs }}>
            {activitySpendFree
              ? `All $0 · ranked by ${modelDisplay.metric}`
              : `Ranked by ${modelDisplay.metric}`}
          </Text>
        ) : null}
        <RankedBars
          items={modelDisplay.items}
          rankedBy={modelDisplay.metric ?? 'spend'}
          maxRows={ROLLUP_BAR_LIMIT + 1}
          accessibilityLabel={`${modelDisplay.metric === 'tokens' ? 'Tokens' : modelDisplay.metric === 'requests' ? 'Requests' : 'Spend'} by model, ${ROLLUP_WINDOW}${modelDisplay.metric ? `, ${activitySpendFree ? 'all $0, ' : ''}ranked by ${modelDisplay.metric}` : ''}`}
          accessibilityHint="Opens the model detail page"
          formatValue={modelFormatValue}
          formatDetail={modelFormatDetail}
          leading={renderModelLeading}
          onPressItem={openModel}
          isItemPressable={isModelPressable}
        />
      </View>

      <View>
        <SectionHeader
          title={`${providerDisplay.metric === 'tokens' ? 'Tokens' : providerDisplay.metric === 'requests' ? 'Requests' : 'Spend'} by provider`}
          scope="30D"
          spokenScope="Last 30 days"
        />
        {providerDisplay.metric ? (
          <Text variant="caption" tone="tertiary" style={{ marginBottom: theme.spacing.xs }}>
            {activitySpendFree
              ? `All $0 · ranked by ${providerDisplay.metric}`
              : `Ranked by ${providerDisplay.metric}`}
          </Text>
        ) : null}
        <RankedBars
          items={providerDisplay.items}
          rankedBy={providerDisplay.metric ?? 'spend'}
          leading={renderProviderLeading}
          maxRows={ROLLUP_BAR_LIMIT + 1}
          accessibilityLabel={`${providerDisplay.metric === 'tokens' ? 'Tokens' : providerDisplay.metric === 'requests' ? 'Requests' : 'Spend'} by provider, ${ROLLUP_WINDOW}${providerDisplay.metric ? `, ${activitySpendFree ? 'all $0, ' : ''}ranked by ${providerDisplay.metric}` : ''}`}
          formatValue={providerFormatValue}
          formatDetail={providerFormatDetail}
        />
      </View>
    </Section>
  );
}

/**
 * Memoized on the consumed query slice only, so lookup fetch flips
 * reported to the root don't re-execute the whole rollup.
 */
const RollupSection = memo(RollupSectionImpl, (prev, next) => {
  return (
    prev.enabled === next.enabled &&
    prev.query.data === next.query.data &&
    prev.query.error === next.query.error &&
    prev.query.isPending === next.query.isPending &&
    prev.query.isFetching === next.query.isFetching &&
    prev.query.fetchStatus === next.query.fetchStatus &&
    prev.query.dataUpdatedAt === next.query.dataUpdatedAt
  );
});

/**
 * One By-day row, memoized on primitive inputs (default shallow equality)
 * so parent re-renders don't re-format all 30 rows. Formatting stays
 * inside the memo boundary.
 */
const DayRow = memo(function DayRow({
  date,
  cost,
  costReported,
  requests,
  tokens,
  tokensReported,
  rowCount,
  freeDayMetric,
}: {
  date: string;
  cost: number;
  costReported: boolean;
  requests: number;
  tokens: number;
  tokensReported: boolean;
  rowCount: number;
  freeDayMetric: 'tokens' | 'requests' | null;
}) {
  const theme = useTheme();
  const rowStyle = useMemo(
    () => ({ paddingVertical: theme.spacing.sm, minHeight: 44 }),
    [theme.spacing.sm]
  );
  const dayLabel = date === 'unknown' ? 'Date not reported' : formatDayLabel(date);
  const requestsLabel = `${formatInteger(requests)} ${requests === 1 ? 'request' : 'requests'}`;
  const tokensLabel = `${formatInteger(tokens)} ${tokens === 1 ? 'token' : 'tokens'}`;
  const tokensNotReportedLabel = 'token counts not reported';
  // Promoted slot is cost/tokens/requests by branch.
  const branchSubtitle =
    freeDayMetric === 'tokens'
      ? `${formatInteger(requests)} req`
      : freeDayMetric === 'requests'
        ? undefined
        : tokensReported
          ? `${formatInteger(requests)} req · ${formatTokens(tokens)} tok`
          : 'Token counts not reported';
  const subtitle =
    date === 'unknown'
      ? // Pluralised by folded row count, plus the branch figures.
        `${rowCount === 1 ? 'Row' : `${rowCount} rows`} without a date${
          branchSubtitle ? ` · ${branchSubtitle}` : ''
        }`
      : branchSubtitle;
  const value =
    freeDayMetric === 'tokens'
      ? tokensReported
        ? formatTokens(tokens)
        : '—'
      : freeDayMetric === 'requests'
        ? formatInteger(requests)
        : costReported
          ? formatMoney(cost)
          : '—';
  // One stop, figures spelled out and matched to the on-screen branch:
  // free windows announce no $0.00 column; unreported figures say so.
  const dayAccessibilityLabel =
    freeDayMetric === 'requests'
      ? `${dayLabel}, ${requestsLabel}`
      : freeDayMetric === 'tokens'
        ? `${dayLabel}, ${requestsLabel}, ${tokensReported ? tokensLabel : tokensNotReportedLabel}`
        : `${dayLabel}, ${requestsLabel}, ${
            tokensReported ? tokensLabel : tokensNotReportedLabel
          }, ${costReported ? formatMoney(cost) : 'spend not reported'}`;
  return (
    <ListRow
      title={dayLabel}
      accessibilityLabel={dayAccessibilityLabel}
      subtitle={subtitle}
      value={value}
      style={rowStyle}
    />
  );
});

function StatGridItem({
  label,
  value,
  detail,
  style,
  reserveLabelLines = false,
  reserveValueLines = false,
  detailLines,
}: {
  label: string;
  value: string;
  detail: string;
  style?: React.ComponentProps<typeof View>['style'];
  /** Bottom-row tiles share one value baseline. */
  reserveLabelLines?: boolean;
  /** Tiles reserve the two-line value block for a shared detail baseline. */
  reserveValueLines?: boolean;
  /** Detail line cap (default 2); grid details need more at 2x type. */
  detailLines?: number;
}) {
  return (
    <View style={style}>
      <Stat
        label={label}
        value={value}
        detail={detail}
        reserveLabelLines={reserveLabelLines}
        reserveValueLines={reserveValueLines}
        detailLines={detailLines}
      />
    </View>
  );
}
