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
import { LOGS_URL as LOGS } from '../lib/api/capabilities';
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

const LOGS_URL = LOGS;

/* ---------------------------------------------------------------- screen -- */

export default function ActivityScreen() {
  const router = useRouter();

  const connected = useIsConnected();
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialError = useCredentialStore((s) => s.error);
  // `isRevalidating` is deliberately NOT subscribed here: its only consumer
  // is the checking+error retry's `busy`, and a root subscription re-rendered
  // this whole screen twice on every foreground probe for a value the
  // connected path never reads. `CredentialCheckingError` below subscribes
  // locally instead (the Overview/Keys fix).
  const verifyCredential = useCredentialStore((s) => s.verify);
  const tier = useCredentialTier();
  const canReadActivity = useCan('activity.rollup');

  // The rollup query lives here, not in `RollupSection`, because the root
  // `Screen`'s pull-to-refresh has to name it: `onRefresh` and `refreshTitle`
  // are the query's `refetch` and `dataUpdatedAt`. Down in the section it was
  // unreachable from the screen edge, so the rollup — the one part of this
  // screen that changes under the reader — could only be re-read by leaving
  // and remounting.
  const activityQuery = useActivity(tier, canReadActivity);
  // The lookup query lives in `LookupSection`; lifting it here would
  // re-render the whole screen on every lookup fetch change. Instead the
  // section registers its refetch upward via a ref callback and reports
  // (submitted-id presence, fetching) so pull-to-refresh can fan out to both
  // queries — mirroring the generation screen's `refetchBoth`. A regular key
  // (no rollup) still gets a pull gesture once a lookup is submitted.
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
  // Server `Retry-After` wait on the retained rollup error: the pull control
  // disables until it expires (`Screen` owns the wake), and the handler
  // below re-checks the deadline in code — on iOS `Screen` strips the
  // native `RefreshControl.enabled`, so the in-handler gate is the layer
  // that actually stops a pull inside the wait re-earning a fresh 429.
  const refreshDisabledUntil = activityQuery.error
    ? toApiError(activityQuery.error).retryAfterUntil
    : undefined;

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

      {/* Credential gates, mirroring members/workspaces: a settled
          `checking` + retained error IS pending (`useCredentialPending`
          includes it — checking with no profile yet), but this retry
          branch is checked before the skeleton branch below, so the error
          renders its retry instead of a skeleton; a `checking` credential
          with no verdict yet keeps the skeleton instead of flashing the
          definitive disconnected headline. */}
      <CredentialSettleAnnouncer
        pending={!connected && (credentialPending || credentialStatus === 'checking')}
        copy={
          !connected && credentialStatus !== 'checking' && !credentialPending
            ? credentialStatus === 'invalid'
              ? `${NO_KEY_HEADLINES.invalid}. OpenRouter did not accept the stored key. Connect a different key to look up a request; the 30-day rollup needs a Management key.`
              : `${NO_KEY_HEADLINES.disconnected}. Connect a key to look up a request. Reading the 30-day rollup needs a Management key.`
            : null
        }
      />
      {!connected && credentialStatus === 'checking' && credentialError ? (
        <CredentialCheckingError error={credentialError} onRetry={() => void verifyCredential()} />
      ) : !connected && (credentialPending || credentialStatus === 'checking') ? (
        <SkeletonList rows={4} />
      ) : connected ? (
        // Management keys lead with the rollup; a regular key cannot read it,
        // so the lookup (the one thing it *can* do here) leads and the gate
        // explaining the missing rollup follows below it.
        canReadActivity ? (
          <>
            <RollupSection key="rollup" query={activityQuery} enabled={canReadActivity} />
            <LookupSection
              key="lookup"
              onRegisterRefetch={registerLookupRefetch}
              onRefreshStateChange={reportLookupRefreshState}
            />
          </>
        ) : (
          <>
            <LookupSection
              key="lookup"
              onRegisterRefetch={registerLookupRefetch}
              onRefreshStateChange={reportLookupRefreshState}
            />
            <RollupSection key="rollup" query={activityQuery} enabled={canReadActivity} />
          </>
        )
      ) : (
        <NoKeyState
          headline={
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different key to look up a request; the 30-day rollup needs a Management key.'
              : 'Connect a key to look up a request. Reading the 30-day rollup needs a Management key.'
          }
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

/**
 * The checking+error retry, as a leaf owning the `isRevalidating`
 * subscription: the root never reads it (the connected path ignores it),
 * so subscribing at the root re-rendered the whole screen twice on every
 * credential foreground probe. Here only this card re-renders.
 */
function CredentialCheckingError({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  const busy = useCredentialStore((s) => s.isRevalidating);
  return <ErrorState announceOnMount error={error} onRetry={onRetry} busy={busy} />;
}

/**
 * Announces the credential-settle edge into `NoKeyState`: the labelled
 * "Loading" pulse unmounts into a headline-only card with no live region,
 * so a screen-reader user who opened the tab cold (or deep-linked in)
 * heard the pulse vanish and got no verdict. Mounted already settled is
 * silent (the ref seeds from the mount value — there was no pulse to
 * replace); the pending→settled edge speaks once, gated on tab focus +
 * app-active WITHOUT advancing the ref while inactive, so a settle made
 * blurred/backgrounded announces exactly once on return (the house
 * announcer pattern). Renders nothing.
 */
function CredentialSettleAnnouncer({ pending, copy }: { pending: boolean; copy: string | null }) {
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const wasPendingRef = useRef(pending);
  useEffect(() => {
    if (!focused || !appActive) return;
    const wasPending = wasPendingRef.current;
    wasPendingRef.current = pending;
    if (wasPending && !pending && copy) announce(copy);
  }, [focused, appActive, pending, copy]);
  return null;
}

/* ---------------------------------------------------------------- lookup -- */

/*
 * The generation-id pattern, extractor and length bound live in
 * `./activity-generation-id` (negative-boundary guard, 128-char cap mirroring
 * the detail screen) so extraction logic has one home.
 */

/** Width reserved for the Paste/Clear trailing slot (see the trailing swap). */
const PASTE_SLOT_MIN_WIDTH = 64;

/**
 * The only per-request view the API supports.
 *
 * The navigation is deliberately *deferred*: `Link` would route to
 * `/generation/[id]` before the id had been checked, so the failure would land
 * on the detail screen instead of here. Pressing the button fetches first and
 * navigates only on success, which is why this uses the router directly.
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
  // Epoch the lookup was submitted under (#15): the render-time gate below
  // disables the query synchronously on the very first new-epoch render,
  // before the epoch-cleanup effect below can clear `lookup` — otherwise
  // TanStack's observer fires the stale id under the new credential.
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
    // Same-tier credential replacement keeps this section mounted (the
    // store stays `connected` through the probe) and bumps the epoch, so a
    // lookup submitted under the old account would otherwise re-key to the
    // new epoch and auto-navigate under it with no fresh intent. Clear the
    // submitted lookup (typed input survives for a deliberate re-submit)
    // and invalidate any in-flight refetch for the old credential.
    submitTokenRef.current += 1;
    navigated.current = null;
    lookupRef.current = null;
    setLookup(null);
  }, [epoch]);

  const query = useGeneration(lookupEpoch === epoch ? lookup : null);
  const { refetch } = query;
  const isFetching = query.isFetching;

  // The lookup error's `Retry-After` deadline, captured by the registered
  // pull-to-refresh fn below: the registration effect re-runs when the
  // deadline changes, so the fn never gates on a stale wait.
  const lookupRetryAfterUntil = query.isError ? toApiError(query.error).retryAfterUntil : undefined;
  useEffect(() => {
    if (!onRegisterRefetch) return;
    const fn = () => {
      // In-handler gate (the root `Screen` pattern): on iOS the native
      // pull control's disabled state is stripped, so a pull inside the
      // server's wait must not re-earn a fresh 429 here either.
      if (lookupRetryAfterUntil !== undefined && Date.now() < lookupRetryAfterUntil) return;
      void refetch();
    };
    onRegisterRefetch(fn);
    return () => onRegisterRefetch(null);
  }, [onRegisterRefetch, refetch, lookupRetryAfterUntil]);
  useEffect(() => {
    // Gated on `!isPending`, like the rollup term at the root: on a
    // first-ever lookup the button's own spinner already answers the
    // press, and reporting the raw fetch also lit the top RefreshLine /
    // pull spinner for a fetch nobody pulled.
    onRefreshStateChange?.(lookup !== null, query.isFetching && !query.isPending);
  }, [onRefreshStateChange, lookup, query.isFetching, query.isPending]);

  const open = useCallback(
    (id: string, data: { id?: string | null } | undefined) => {
      if (!isFocusedRef.current) return;
      // Sole owner of the navigated latch: every delivery path (the effect
      // below and a same-id refetch's `.then`) funnels through here, so a
      // lookup opens exactly once per explicit submit. Setting the latch
      // only when actually pushing means a blur-delivered lookup is not
      // consumed early, while a refocus after returning from detail (or a
      // changed-data effect racing the refetch) cannot push a second copy.
      if (navigated.current === id) return;
      navigated.current = id;
      // Server-id discipline, mirroring the detail screen: the returned id
      // is trusted only when it is itself a valid generation id (trimmed,
      // `gen-` shape, within the shared length bound); an empty, padded-
      // garbage or over-long echo must not replace the id the user actually
      // submitted and fetched.
      const serverId = validGenerationId(data?.id) ?? id;
      router.push({ pathname: '/generation/[id]', params: { id: serverId } });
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
      // A bulk insertion (paste / autofill / hardware keyboard paste) is not
      // ordinary typing: run extraction on it now so a pasted Logs URL,
      // prose or wrapped id is stored as the bare id, and a pasted API key
      // (`sk-…`/`Bearer …`) is never retained verbatim in this plaintext
      // field. Single-keystroke typing (delta of one, no whitespace,
      // within the length bound) is stored exactly as typed.
      const isBulkInsert = text.length - input.length > 1;
      // Credential shape is checked on *every* change, independent of the
      // length delta: a paste replacing a selection with a credential no
      // longer than the replaced text has a delta ≤ 1 and would otherwise
      // slip through stored verbatim. Typed `gen-…` ids never match the
      // credential shapes, so this cannot clear an in-progress id.
      const credentialLike = looksLikeCredential(text);
      const isSuspicious =
        isBulkInsert || credentialLike || text.length > GENERATION_ID_MAX_LENGTH || /\s/.test(text);
      if (isSuspicious) {
        const extractedNow = extractGenerationId(text);
        if (extractedNow) {
          if (extractedNow.length > GENERATION_ID_MAX_LENGTH) {
            // Retain only the extracted tail, never the surrounding text
            // (a long URL/prose paste), so submitting surfaces the length
            // error without keeping the rest verbatim in the field.
            setInput(extractedNow);
            setFormatError(null);
            if (lookup && extractedNow.trim() !== lookup) setLookup(null);
            return;
          }
          if (extractedNow !== text) {
            setInput(extractedNow);
            setFormatError(null);
            if (lookup && extractedNow.trim() !== lookup) setLookup(null);
            return;
          }
          // Extracted id is exactly the text: fall through to plain store.
        } else if (credentialLike) {
          // Clear without echoing the secret anywhere (field, error, log).
          setInput('');
          // The API-key wording rides the formatError itself: TextField
          // owns the announcement, so a separate `announce()` here spoke twice.
          setFormatError(
            'That looks like an API key, not a generation id — nothing was pasted. Paste the gen-… id exactly as in the response header or Logs dashboard.'
          );
          setLookup(null);
          return;
        } else if (isBulkInsert) {
          // A bulk paste with no gen-id in it has no business in this
          // field regardless of shape (an `AIza…` key, a bare token, a
          // long URL): the field holds only ids, so retain none of it.
          setInput('');
          setFormatError(
            'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.'
          );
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
          setFormatError(
            'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.'
          );
          return;
        }
        // Defense in depth: `extractGenerationId` truncates glued forms and
        // `handleChange` already guards the store path, but a
        // credential-shaped extraction must never reach the field or a
        // lookup — belt-and-braces against future extraction changes.
        if (looksLikeCredential(extracted)) {
          setFormatError(
            'That looks like an API key, not a generation id — nothing was pasted. Paste the gen-… id exactly as in the response header or Logs dashboard.'
          );
          return;
        }
        if (extracted.length > GENERATION_ID_MAX_LENGTH) {
          setFormatError(
            `That gen-… id is longer than a generation id can be (max ${GENERATION_ID_MAX_LENGTH} characters). Paste the complete id exactly as in the response header or Logs dashboard.`
          );
          return;
        }
        handleChange(extracted);
        // The Paste control unmounts the moment the field is non-empty
        // (it swaps to Clear), so without this the activating press drops
        // focus to the body. Mirror `clearInput`: announce, then refocus.
        announce('Generation ID pasted — press Open request');
        inputRef.current?.focus();
      } catch {
        if (!mountedRef.current || submitTokenRef.current !== tokenAtStart) return;
        setFormatError('Clipboard is empty or unavailable — type the gen-… id manually.');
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
      setFormatError(
        'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.'
      );
      return;
    }
    // Defense in depth: `extractGenerationId` truncates glued forms and the
    // field's change handler already guards the store path, but a
    // credential-shaped extraction must never reach `setInput`/`setLookup`
    // — belt-and-braces against future extraction changes.
    if (looksLikeCredential(extracted)) {
      setFormatError(
        'That looks like an API key, not a generation id — nothing was looked up. Paste the gen-… id exactly as in the response header or Logs dashboard.'
      );
      return;
    }
    if (extracted.length > GENERATION_ID_MAX_LENGTH) {
      // Mirror the detail screen's bound locally: a longer `gen-…` tail
      // (a long match inside a Logs URL/prose, truncated at the field's
      // maxLength) can only 404/414 there, so say the shape is the problem
      // instead of spending a round-trip on a generic not-found.
      setFormatError(
        `That gen-… id is longer than a generation id can be (max ${GENERATION_ID_MAX_LENGTH} characters). Paste the complete id exactly as in the response header or Logs dashboard.`
      );
      return;
    }
    setFormatError(null);
    if (extracted !== input) setInput(extracted);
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
    // The token bump and latch reset sit *below* the mid-flight guard: doing
    // them first invalidated the in-flight refetch's `.then` and left the
    // button dead until a third press.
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
    // The latch lives in `open` alone: this effect only *offers* the settled
    // lookup, and `open` decides (focus + latch) whether to push. Spending
    // the latch here — before `open`'s focus check — silently dropped a
    // lookup that completed while blurred, while a refetch `.then` racing
    // this effect double-pushed. Leaving it unconsumed lets the `isFocused`
    // dep deliver the navigation on refocus, exactly once.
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
            // Fixed-width slot: the input is `flex: 1`, so swapping a ~64pt
            // Paste button for a 36pt Clear on the first keystroke would
            // resize the box mid-typing and re-break a wrapped long id.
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

        {/* One CTA per state: when the lookup error is retryable, the
            ErrorState below renders its own retry, so this button disables
            (two stacked same-action buttons at different widths otherwise).
            For a non-retryable error the ErrorState renders no retry and
            this button's same-id re-read stays the single live action. */}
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
              // `GET /generation` is readable by BOTH key classes
              // (`capabilities.ts` lists `generation.detail` for regular and
              // management keys), so the shared `forbidden_management_key`
              // headline/remedy ("create a Management key") is false advice
              // here for a regular key and nonsense for a management key that
              // already has one — the generation screen's `GenerationErrorCard`
              // documents and avoids exactly this trap. Rebuild that one kind
              // as a plain cannot-see-it error with the remedy suppressed
              // (`remedy: null` survives the kind default), keeping its
              // retry/wait behaviour; every other kind renders as classified.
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

        {/* Submitted while offline: the query is paused, not failed, and
          will run on reconnect (TanStack resumes paused queries). Say so
          instead of leaving a pressed button that appears to do nothing. */}
        {(() => {
          const waiting =
            lookup !== null &&
            lookupEpoch === epoch &&
            (isOfflinePending(query.isPending, query.fetchStatus, online) ||
              query.fetchStatus === 'paused');
          return (
            <>
              {/* Pre-mounted empty live region (the TextField pattern): a
                  region that mounts already containing text stays silent, so
                  the waiting verdict is filled in here on the transition
                  instead of relying on a mount-with-content region. */}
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
          {/* Same `InlineLink` treatment as every other logs link (Generation):
            pressed/hover underline, focus outline and the external glyph.
            The explicit 44pt style is needed on native, where InlineLink's
            own 44pt box is web-only and it relies on hitSlop alone. */}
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
  if (!bars.every((i) => i.value === 0)) return { items: [...bars], metric: null };
  const tokenTotal = bars.reduce((sum, i) => sum + i.tokens, 0);
  const metric = tokenTotal > 0 ? 'tokens' : 'requests';
  return {
    items: bars.map((i) => ({ ...i, value: metric === 'tokens' ? i.tokens : i.requestCount })),
    metric,
  };
}
const ROLLUP_WINDOW = 'over the last 30 completed days';

/**
 * Screen-local sums use `saturatedAdd` from `lib/analytics/summary`
 * (the same saturating arithmetic `summarizeActivity` applies to every
 * hero/bar figure): two max-magnitude finite rows (`1e308` + `1e308`)
 * overflow a plain `+=` to `Infinity`, which every formatter dashes —
 * reading as "not reported" for a figure that very much was.
 */

interface DayBucket {
  date: string;
  cost: number;
  requests: number;
  tokens: number;
  rowCount: number;
  /** Every row this day reported `usage` (a folded null is not a measured $0). */
  costReported: boolean;
  /** Every row this day reported both token counts (a folded null is not 0). */
  tokensReported: boolean;
}

/** Pending rollup skeleton, as a leaf owning the font-scale subscription
 * (`useScaledLineHeight` per distinct line-height) so a width/height-only
 * change (rotation, split-screen drag, web resize) re-renders only this
 * subtree instead of re-executing the whole rollup. SectionHeaders stay
 * OUTSIDE every pulse (an accessible pulse groups descendants into one
 * stop and swallows heading roles); only the hero keeps a pulse — the
 * By-day bars render static (a bare `Skeleton` without an enclosing pulse
 * does not animate), so the two regions never run concurrent infinite
 * animations on a low-end GPU. */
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
  // One observer for icons + stamp + error (the `useProviderIconsWithMeta`
  // prescription in `hooks/queries`): the former `useProviderIcons` +
  // `useProviderIconsUpdatedAt` pair registered two tab-return refetches
  // that raced and cancelled each other after the icons went stale.
  const { icons: providerIcons, dataUpdatedAt: providerIconsUpdatedAt } =
    useProviderIconsWithMeta(enabled);

  const rows = useMemo<ActivityItem[]>(() => query.data ?? [], [query.data]);
  const summary = useMemo(() => summarizeActivity(rows), [rows]);

  // The settled-empty EmptyState below carries no live region, and it
  // mounts asynchronously in place of the skeleton — so announce the
  // empty verdict on the pending→settled edge only (mirroring
  // `GenerationErrorCard` on the detail screen), instead of leaving a
  // focused "Loading" pulse to unmount into silence. A mount that is
  // already settled (cached data) never announces: there was no pulse
  // to replace, and re-announcing on every later render would speak
  // over the reader. The copy mirrors the EmptyState body below.
  const wasPendingRef = useRef(query.isPending);
  const settledEmpty = summary.isEmpty && query.data !== undefined;
  const emptyIsStale = query.isError || query.fetchStatus === 'paused';
  useEffect(() => {
    // Focus/active gated WITHOUT advancing `wasPendingRef` while inactive
    // (every house announcer): this tab stays mounted while blurred, so an
    // ungated settle spoke over the focused tab — and a settle in the
    // background fired into the void with the ref already advanced, staying
    // silent on return. Deferred, it speaks exactly once on return.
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

  // Strict spend-free gate, derived from the rows because
  // `summarizeActivity` folds null numerics to 0 and nets refunds:
  // `summary.spendFree` alone (`requests > 0 && totalCost === 0`) also
  // fires for BYOK-only windows (credit $0 beside a BYOK row), +$5/−$5
  // refund offsets, and unreported (`null`) usage. "All requests free"
  // is only measured when every row *reported* usage of exactly 0 (which
  // also excludes any negative/refund row) and every row reported BYOK
  // spend of exactly 0.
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

  /**
   * One row per UTC day, summed across every model and endpoint the rollup
   * carries. This is the closest honest approximation to a history view: real
   * data, aggregated — never dressed up as individual requests.
   */
  const days = useMemo<DayBucket[]>(() => {
    const byDate = new Map<string, DayBucket>();
    for (const row of rows) {
      // Strict calendar validation, not a trim: `'2026-09-28garbage'` or
      // `'2026-02-30'` would otherwise mint a duplicate same-label day row
      // beside the real day. Anything that is not a real calendar day
      // buckets with the undated rows.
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
  const undatedRowCount = days.find((day) => day.date === 'unknown')?.rowCount ?? 0;

  // Free-only windows re-value "By day" onto traffic, mirroring the hero and
  // `revalueActivityBars` above: tokens take the promoted value slot (fallback:
  // requests when no tokens were reported at all). The gate is the global
  // strict `activitySpendFree`, never a per-day cost, and the metric is chosen once
  // for the whole list — mixing $0.00, token and request figures down one
  // right-aligned column would make the rows incomparable at a glance. When
  // requests are promoted the subtitle is dropped rather than demoted to a
  // wall of "0 tok" — the token figure is zero (or unreported) for every day.
  const freeDayMetric: 'tokens' | 'requests' | null = activitySpendFree
    ? summary.hasTokens && summary.promptTokens + summary.completionTokens > 0
      ? 'tokens'
      : 'requests'
    : null;

  const openModel = useCallback(
    (item: RankedItem) => {
      // Belt-and-braces trim: summary keys are already cleaned, but a
      // padded key must never route with its padding (or look pressable
      // here while the row predicate disagrees).
      const id = item.key.trim();
      // The strict shared predicate, not merely a slash (Overview's gate):
      // it excludes the folded sentinels (`__other__`, `__rest__`, `unknown`)
      // explicitly — `__rest__` was previously excluded only via the slash
      // check — and rejects ids carrying a lone surrogate (or `%`, `#`,
      // `?`, whitespace, dot segments) whose percent-encoding makes Expo
      // Router's `encodeURIComponent` throw synchronously — an uncaught
      // crash on every tap of that row.
      if (!isPressableModelKey(id)) return;
      router.push({ pathname: '/model/[id]', params: { id } });
    },
    [router]
  );

  // Stable `RankedBars` callbacks (#5): the component is memoized and keys
  // its summary/detail/leading memos on these props' identity, so inline
  // arrows at the callsites rebuilt them on every render. Each callback
  // depends only on the metric it formats for (and the provider icons for
  // the model leading logo), mirroring Overview's top-models callbacks.
  const modelFormatValue = useCallback(
    (value: number) => {
      // Re-valued rows carry their unit in the value itself: pressable rows
      // suppress `RankedBars`' summary, so without it a screen-reader user
      // hears a bare "label, 1,234" under a heading that (pre-fix) still
      // called the section spend.
      if (modelDisplay.metric === 'tokens')
        return `${formatTokens(value)} ${value === 1 ? 'token' : 'tokens'}`;
      if (modelDisplay.metric === 'requests')
        return `${formatInteger(value)} ${value === 1 ? 'request' : 'requests'}`;
      return formatMoney(value);
    },
    [modelDisplay.metric]
  );
  const modelFormatDetail = useCallback(
    (item: RankedItem) => {
      if (!modelDisplay.metric) {
        return item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined;
      }
      if (modelDisplay.metric === 'requests') return undefined;
      return item.requestCount > 0 ? `${formatInteger(item.requestCount)} req` : undefined;
    },
    [modelDisplay.metric]
  );
  // No focused/online props: with the signals omitted each logo subscribes
  // itself (`VendorLogoSignalled`) via the shared-module stores, so a
  // focus/connectivity flip re-renders only the ≤9 logo leaves. Passing the
  // signals made this callback change identity on every flip, busting
  // RankedBars' memo equality and re-rendering every model row (with a
  // throwaway probe call per row) mid-transition. The icons stamp rides
  // along as `retryKey` (deps included): a successful icons refetch that
  // returns the same URLs must re-enable transiently failed URIs, and only
  // the stamp changing says so — the map identity cannot under structural
  // sharing.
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
  // The provider list carries no logos, but it sits directly under the
  // model list on the same uncarded plane: reserving the same 20pt leading
  // slot (+8pt margin inside `RankedBars`) keeps both label columns
  // aligned instead of staggering by 28pt between sibling sections.
  const renderProviderLeading = useCallback(() => <View style={{ width: 20, height: 20 }} />, []);
  const isModelPressable = useCallback(
    (item: RankedItem) => isPressableModelKey(item.key.trim()),
    []
  );
  const providerFormatValue = useCallback(
    (value: number) => {
      if (providerDisplay.metric === 'tokens')
        return `${formatTokens(value)} ${value === 1 ? 'token' : 'tokens'}`;
      if (providerDisplay.metric === 'requests')
        return `${formatInteger(value)} ${value === 1 ? 'request' : 'requests'}`;
      return formatMoney(value);
    },
    [providerDisplay.metric]
  );
  const providerFormatDetail = useCallback(
    (item: RankedItem) => {
      if (!providerDisplay.metric) {
        return item.hasShare ? formatPercent(item.share, { decimals: 0 }) : undefined;
      }
      if (providerDisplay.metric === 'requests') return undefined;
      return item.requestCount > 0 ? `${formatInteger(item.requestCount)} req` : undefined;
    },
    [providerDisplay.metric]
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

  // Only a settled read may claim an empty window: a pending/paused read
  // that somehow reaches here has measured nothing.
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
          // One retry per state: on a failed refresh the PartialNotice
          // above already carries the (alert-semantics) retry, so the
          // EmptyState drops its duplicate "Check again" button.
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
      {/* The header FreshnessNote deliberately gets no `error` prop: the
        PartialNotice above owns the failed refresh + retry, and stating
        it again in the header announced one failure twice. */}
      <View>
        <SectionHeader
          title="Last 30 completed days"
          action={<FreshnessNote timestamp={query.dataUpdatedAt || null} suffix="" />}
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
          {activitySpendFree ? (
            // Free-only window: a $0.00 Spend hero would bury the traffic that
            // actually happened, so tokens (fallback requests) take the hero
            // slot and the zero spend is stated in words, mirroring
            // Overview/Usage.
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
          ) : summary.totalCost === 0 && anyUsageUnreported ? (
            // Credit spend was folded from unreported (`null`) usage: a
            // measured "$0.00" would be fabricated, so the hero says the
            // figure was not reported (MoneyDisplay renders null as a dash).
            // Not gated on requests: a window can fold requests to 0 while
            // tokens keep it non-empty, and must not fall through to $0.00.
            <View testID="activity-spend-stat" style={{ width: '100%' }}>
              <Text variant="overline" tone="tertiary">
                Spend
              </Text>
              <MoneyDisplay amount={null} caption="OpenRouter credit spend not reported" />
            </View>
          ) : anyUsageUnreported ? (
            // Mixed reported/null rows: the total is a reported-rows subtotal,
            // never the window total — caption it as such (the Cost-per-request
            // tile dashes the same figure, "Spend not reported").
            <View testID="activity-spend-stat" style={{ width: '100%' }}>
              <Text variant="overline" tone="tertiary">
                Spend
              </Text>
              <MoneyDisplay
                amount={summary.totalCost}
                caption="OpenRouter credit spend on reported rows only — not reported for every row"
              />
            </View>
          ) : summary.requests > 0 && summary.totalCost === 0 && everyUsageReportedZero ? (
            // Credit spend measured at exactly $0 but the window is not
            // proven free (BYOK spend > 0, or BYOK unreported, beside the
            // BYOK row below): say "no credit spend", never "all free".
            <View testID="activity-spend-stat" style={{ width: '100%' }}>
              <Text variant="overline" tone="tertiary">
                Spend
              </Text>
              <MoneyDisplay amount={0} caption="No OpenRouter credit spend" />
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
           * BYOK spend is a *separate* ledger, and hiding it makes a BYOK-heavy
           * account look almost idle. `usage` on an activity row is credit
           * spend; `byok_usage_inference` is the upstream provider's own cost,
           * estimated at market rates and billed to the provider rather than to
           * OpenRouter. Summing them is what OpenRouter's own `total_usage`
           * metric does, so this row is the only place the app can show the
           * combined figure without pretending it came from one of them. It is
           * a divided row inside the same card — full width, below the grid —
           * never another grid cell. Its `detailLines={6}` is raised only on
           * this Stat (the default is 2): the long caveat wraps past two lines
           * on a narrow phone / at larger type — at 2x Dynamic Type on a
           * 360dp phone the 117-char variant needs ~6 lines — and the tail a
           * 2-line cap drops is exactly the "estimated at market rates"
           * qualifier that keeps the figure honest.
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
                ? // Each ledger's incompleteness is named separately: the
                  // credit hero is complete when usage was reported on
                  // every row even if BYOK was not, and vice versa — the
                  // old single "may be incomplete" sentence blamed the
                  // wrong ledger. The combined figure is then honestly the
                  // sum of the two reported subtotals (the reported rows of
                  // the two ledgers need not be the same rows), saturated
                  // two-sided so `-MAX + -MAX` cannot overflow to a dash.
                  anyUsageUnreported && anyByokUnreported
                  ? `Spend above is OpenRouter credit only and may be incomplete: some rows did not report credit spend. BYOK spend is also incomplete: some rows did not report BYOK spend. Combined across both ledgers (BYOK estimated at market rates) the sum of the two reported subtotals is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                  : anyUsageUnreported
                    ? `Spend above is OpenRouter credit only and may be incomplete: some rows did not report credit spend. Combined across both ledgers (BYOK estimated at market rates) the sum of the two reported subtotals is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                    : anyByokUnreported
                      ? `Spend above is OpenRouter credit only. BYOK spend is incomplete: some rows did not report BYOK spend. Combined across both ledgers (BYOK estimated at market rates) the sum of the two reported subtotals is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                      : `Spend above is OpenRouter credit only. Combined across both ledgers (BYOK estimated at market rates) it is ${formatMoney(saturatedAdd(summary.totalCost, summary.byokCost))}.`
                : null,
              // A zero here means "unreported" (the 'unknown' sentinel is
              // excluded from the distinct counts), not "zero ran" — omit
              // that half of the clause rather than stating a phantom count.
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
 * `RollupSectionImpl` memoized on the consumed query slice only — never the
 * whole query object's identity (fresh every root render, e.g. on each
 * lookup fetch flip reported up for pull-to-refresh): a flip this section
 * does not render from must not re-execute the whole rollup (hero formats,
 * stat grid, day rows). Everything rendered derives from these fields
 * (`data` is structurally shared, so an unchanged read keeps its ref).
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
 * One By-day row, memoized on its primitive inputs so a parent re-render
 * (refresh start/end, foreground, credential flips) does not re-format and
 * re-render all 30 rows when nothing about a day changed. Every prop is a
 * primitive string/number/boolean, so the default shallow comparison is
 * the correct equality. Formatting lives inside the memo boundary for the
 * same reason: computing the labels in the parent's `days.map` would pay
 * the format cost on every row before the bail could happen.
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
  // Branch-appropriate visible figures (dated rows): the promoted slot is
  // cost / tokens / requests by branch; unreported tokens are never spelled
  // as a folded figure — the tokens slot dashes or is omitted by branch.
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
      ? // Pluralised by the raw row count the bucket folded, with the same
        // branch figures dated rows show appended (none beyond the label
        // in the free-requests branch, matching the dated rows there).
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
  // One accessibility stop for date + figures, spelled out in full (the
  // visible row abbreviates to "3 req · 150 tok" / "$1.50"), and matched to
  // the metric branch on screen: a free window's rows carry no cost column,
  // so the label does not announce a wall of "$0.00" the visual row
  // deliberately dropped — and the requests branch, where tokens are
  // unreported for every day, does not announce "0 tokens" either. A day
  // whose spend was never reported announces exactly that, not a folded $0;
  // likewise unreported/partial tokens announce "token counts not reported",
  // never a folded prompt-only (or zero) figure.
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
  /** Forwarded to `Stat`: bottom-row tiles share one value baseline. */
  reserveLabelLines?: boolean;
  /** Forwarded to `Stat`: tiles reserve the two-line value block so a
   * wrapped value cannot push one tile's detail below its row-mates'. */
  reserveValueLines?: boolean;
  /** Forwarded to `Stat`: detail cap (default 2) — grid details such as
   * "Days with at least one request" need more at 2x Dynamic Type. */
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
