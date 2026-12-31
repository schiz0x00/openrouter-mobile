/**
 * One API key: its state, its edit form, and its deletion.
 *
 * Two constraints shape this screen:
 * 1. An empty cap field means "no limit", never "$0" (the wire uses
 *    `limit: null`). The form has an explicit No limit / Set a cap choice,
 *    and $0 is rejected rather than reinterpreted.
 * 2. Deletion is permanent and remote: clients holding the secret start
 *    failing with 401 immediately. The confirmation says so, says more when
 *    the key may be the connected one, and cannot be dismissed mid-DELETE.
 *
 * Layout: status strip, at most one notice (connected > uncapped >
 * disabled), then Edit, then facts below the fold. Leaving while dirty
 * asks before discarding.
 *
 * Data comes from `useApiKeys` (the keys tab's cache), falling back to
 * `useApiKey` when the key is beyond the held list page. Only fields
 * `PATCH /api/v1/keys/{hash}` accepts are editable; expiry is read-only.
 * Shared form logic lives in `components/keys/keyForm`.
 */

import { openExternalOrSay } from '../../lib/external';
import { useQueryClient } from '@tanstack/react-query';
import { router, Stack, useIsFocused, useLocalSearchParams, useNavigation } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InteractionManager, View, type TextStyle } from 'react-native';

import { Icon } from '../../components/ui/Icon';
import { FreshnessNote } from '../../components/FreshnessNote';
import { KeySpendBreakdown } from '../../components/keys/KeySpendBreakdown';
import { ManagementGate } from '../../components/ManagementGate';
import {
  CAP_MODE_OPTIONS,
  KEY_NAME_MAX_LENGTH,
  NAME_HINT,
  NAME_PLACEHOLDER,
  capKeyNameForSubmit,
  capMeterCaption,
  decimalSeed,
  displayName,
  isKeyCapped,
  asResetChoice,
  RESET_OPTIONS,
  RESET_TO_API,
  resetCaption,
} from '../../components/keys/keyForm';
import {
  announce,
  Button,
  Chip,
  consumptionTone,
  EmptyState,
  ErrorState,
  ListRow,
  Notice,
  ProgressMeter,
  RowGroup,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  Sheet,
  Skeleton,
  SkeletonPulse,
  Text,
  TextField,
  ToggleRow,
  useScaledLineHeight,
} from '../../components/ui';
import { NO_KEY_HEADLINES } from '../../components/ui/States';
import {
  deleteIsConverged,
  settleOrPaused,
  useApiKey,
  useApiKeys,
  useDeleteApiKey,
  useUpdateApiKey,
} from '../../hooks/queries';
import { summarizeKeyUsage } from '../../lib/analytics/summary';
import { KEYS_URL } from '../../lib/api/capabilities';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import { fetchKeyInfo } from '../../lib/api/openrouter';
import type { ApiKey, LimitReset } from '../../lib/api/schemas';
import { expiryState, formatLastUpdated, formatTimestamp } from '../../lib/format/dates';
import { formatMoney, parseAmountInput } from '../../lib/format/numbers';
import { openRouterKeyUrl } from '../../lib/legal';
import type { CredentialProfile } from '../../lib/storage/vault';
import { useIsOnline } from '../../hooks/useTabWarm';
import {
  useCan,
  useCredentialEpoch,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
} from '../../state/credential';
import { haptics, useTheme } from '../../theme/ThemeProvider';

/* --------------------------------------------------------------- helpers -- */

type ResetChoice = (typeof RESET_OPTIONS)[number]['value'];

/**
 * A cadence the selector cannot express (e.g. "yearly"), surfaced verbatim
 * beside it; mapping it silently to "Never" would assert a policy the
 * server never set.
 */
function unlistedReset(value: LimitReset): string | null {
  if (value === null || value === undefined || value === '') return null;
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? null : value;
}

/**
 * The vault stores only the redacted label and tier, never the secret or
 * hash, so the match is label + tier and stays hedged ("looks like").
 * The delete path therefore probes the stored credential afterwards
 * (`GET /key`) instead of trusting the label alone.
 */
function isConnectedKey(key: ApiKey, profile: CredentialProfile | null): boolean {
  if (!profile || !key.label) return false;
  // Tier cross-check: only a regular key can be the connected credential.
  if ((key.is_management_key === true) !== (profile.tier === 'management')) return false;
  return key.label === profile.label;
}

function keyTypeLabel(key: ApiKey): string {
  // Tri-state: an unreported flag must not read as "Inference key".
  if (key.is_management_key === true) return 'Management key';
  if (key.is_management_key === false) return 'Inference key';
  return 'Not reported';
}

/**
 * Tri-state flag (`true`/`false`/absent): absent renders "Not reported",
 * never a claim ("Off") the API did not make.
 */
function onOff(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return 'Not reported';
  return value ? 'On' : 'Off';
}

/**
 * Bound on the post-delete probe: an unbounded wait could hold the delete
 * sheet non-dismissible for over a minute. Abort reads as inconclusive.
 */
const DELETE_PROBE_TIMEOUT_MS = 10_000;

/**
 * Bound on the below-the-fold reveal when interactions never drain.
 */
const BELOW_FOLD_REVEAL_TIMEOUT_MS = 1000;

/**
 * Mount latch for below-the-fold sections: they wait for the push
 * transition to drain so their mount never competes with it; the timeout
 * bounds the wait. A rAF would still fire inside the transition.
 */
function useBelowFoldReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    let settled = false;
    const reveal = () => {
      if (settled) return;
      settled = true;
      setReady(true);
    };
    const handle = InteractionManager.runAfterInteractions(reveal);
    const timer = setTimeout(reveal, BELOW_FOLD_REVEAL_TIMEOUT_MS);
    return () => {
      settled = true;
      handle.cancel();
      clearTimeout(timer);
    };
  }, [ready]);
  return ready;
}

/**
 * On `key` change (credential epoch or route hash): run `onKeyChange`, and
 * reset each mutation once settled. A mutation still pending keeps its
 * latch unadvanced, so its reset is deferred to its settle rather than
 * skipped (resetting mid-flight would swallow its completion callbacks).
 */
function useMutationResetsOnKey(
  key: string,
  deleteMutation: { isPending: boolean; reset: () => void },
  updateMutation: { isPending: boolean; reset: () => void },
  onKeyChange: () => void
) {
  const keyRef = useRef(key);
  const deleteLatchRef = useRef(key);
  const updateLatchRef = useRef(key);
  useEffect(() => {
    if (keyRef.current !== key) {
      keyRef.current = key;
      onKeyChange();
    }
    if (deleteLatchRef.current !== key && !deleteMutation.isPending) {
      deleteLatchRef.current = key;
      deleteMutation.reset();
    }
    if (updateLatchRef.current !== key && !updateMutation.isPending) {
      updateLatchRef.current = key;
      updateMutation.reset();
    }
  }, [key, deleteMutation, updateMutation, onKeyChange]);
}

/**
 * The `beforeRemove` slice the dirty guard needs. `usePreventRemove` is
 * not exported from the `expo-router` top level in SDK 57, so the guard
 * uses the documented listener equivalent.
 */
interface BeforeRemoveEventLike {
  preventDefault: () => void;
  data: { action: unknown };
}

interface NavigationLike {
  addListener?: (
    event: 'beforeRemove',
    handler: (event: BeforeRemoveEventLike) => void
  ) => () => void;
  dispatch?: (action: never) => void;
}

/**
 * Visually hidden, assistive-tech-visible style for the sr-only heading
 * (the native Stack title is not a heading-rotor stop).
 */
const srOnlyHeading: TextStyle = {
  position: 'absolute',
  width: 1,
  height: 1,
  left: -9999,
  top: 0,
  opacity: 0,
  overflow: 'hidden',
};

/* --------------------------------------------------------------- screen -- */

/**
 * Loading shape mirroring the real layout box for box, so geometry does
 * not shift when content lands. Scaled reserves match the real text at
 * large Dynamic Type.
 */
function KeyDetailSkeleton() {
  const theme = useTheme();
  // Scaled so the skeleton does not grow a line at large Dynamic Type.
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const overlineHeight = useScaledLineHeight(theme.type.overline.lineHeight);
  return (
    <SkeletonPulse style={{ gap: theme.spacing.md }}>
      <View style={{ gap: theme.spacing.sm }}>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.sm }}>
          <Skeleton width={76} height={24} radius={theme.radius.pill} />
          <Skeleton width={104} height={24} radius={theme.radius.pill} />
          <Skeleton width={88} height={24} radius={theme.radius.pill} />
        </View>
        <Skeleton width="55%" height={captionHeight} />
        <View style={{ gap: theme.spacing.xs }}>
          <Skeleton width="45%" height={captionHeight} />
          <Skeleton width="100%" height={8} />
        </View>
        <Skeleton width="40%" height={captionHeight} />
      </View>
      {[0, 1].map((i) => (
        <View key={i} style={{ gap: theme.spacing.xs }}>
          <Skeleton width="30%" height={overlineHeight} />
          <Skeleton width="100%" height={64} radius={theme.radius.sm} />
        </View>
      ))}
    </SkeletonPulse>
  );
}

/**
 * Checking+error gate. Owns the volatile `error`/`isRevalidating`
 * subscriptions (and the retry latch) so the screen root, which reads
 * only the boolean form, does not re-render per foreground probe.
 */
function KeyDetailCheckingError() {
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const retryInFlightRef = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (retryInFlightRef.current) return;
    // Retry-After gates this retry too: re-probing inside the named
    // window earns a fresh full deadline. Pull-to-refresh lands here.
    if (credentialError && retryAfterRemainingMs(credentialError) > 0) return;
    retryInFlightRef.current = true;
    setRetrying(true);
    try {
      await verifyCredential();
    } finally {
      retryInFlightRef.current = false;
      setRetrying(false);
    }
  }, [verifyCredential, credentialError]);
  const busy = retrying || credentialVerifying;

  // Error cleared between the parent gate and this render: show the
  // pending skeleton rather than an errorless ErrorState.
  if (!credentialError) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={() => void retryCredential()}
        refreshing={busy}
        refreshTitle={undefined}
      >
        <KeyDetailSkeleton />
      </Screen>
    );
  }
  return (
    <Screen
      testID="key-detail-screen"
      onRefresh={() => void retryCredential()}
      refreshing={busy}
      refreshDisabledUntil={credentialError.retryAfterUntil}
      refreshTitle={undefined}
    >
      <ErrorState error={credentialError} onRetry={() => void retryCredential()} busy={busy} />
    </Screen>
  );
}

/**
 * No-record-yet branch; owns `useIsOnline` so online flips never
 * re-render the settled screen. Picks paused-offline error vs skeleton.
 */
function KeyDetailPendingBranch({
  paused,
  onRefresh,
  refreshing,
  retryBusy,
  refreshDisabledUntil,
}: {
  paused: boolean;
  onRefresh: () => void;
  refreshing: boolean;
  retryBusy: boolean;
  refreshDisabledUntil?: number;
}) {
  const online = useIsOnline();
  if (paused || !online) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={onRefresh}
        refreshing={refreshing}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={undefined}
      >
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={onRefresh}
          busy={retryBusy}
          paused={paused}
          announceOnMount
        />
      </Screen>
    );
  }
  // Online skeleton: pull-to-refresh must acknowledge even mid-load.
  // The shared latch settles via `settleOrPaused`, so repeat pulls coalesce.
  return (
    <Screen
      testID="key-detail-screen"
      onRefresh={onRefresh}
      refreshing={refreshing}
      refreshDisabledUntil={refreshDisabledUntil}
      refreshTitle={undefined}
    >
      <KeyDetailSkeleton />
    </Screen>
  );
}

export default function KeyDetailScreen() {
  const theme = useTheme();
  // Scaled reserves: RN scales text, never dp style values, so raw lineHeights collapse at large Dynamic Type.
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const captionStrongHeight = useScaledLineHeight(theme.type.captionStrong.lineHeight);
  const tier = useCredentialTier();
  const canManage = useCan('keys.manage');
  const profile = useCredentialStore((s) => s.profile);
  const disconnect = useCredentialStore((s) => s.disconnect);
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  // Boolean form only: the error object/`isRevalidating` churn per probe
  // and must not re-render the settled root (see KeyDetailCheckingError).
  const credentialHasError = useCredentialStore((s) => s.error !== null);
  const credentialEpoch = useCredentialEpoch();
  const isFocused = useIsFocused();
  const isFocusedRef = useRef(isFocused);
  const mountedRef = useRef(true);
  useEffect(() => {
    isFocusedRef.current = isFocused;
    return () => {
      isFocusedRef.current = false;
    };
  }, [isFocused]);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );
  const navigation = useNavigation() as unknown as NavigationLike | null | undefined;

  // Announcements ride the shared `announce()` singleton alone: a
  // screen-local live region would double-speak on web.
  const say = announce;
  // Stamp of the last warning announcement. The clean-to-dirty
  // announcement yields to a warning from the same interaction (two in
  // one commit clobber each other).
  const lastSayAtRef = useRef(0);

  // Timestamp guard for bare back pops: a double-tap must not pop twice,
  // and a no-op back at a root deep link must not wedge the guard.
  const lastBackRef = useRef(0);
  const handleBackToKeys = useCallback(() => {
    const now = Date.now();
    if (now - lastBackRef.current < 600) return;
    lastBackRef.current = now;
    router.back();
  }, []);

  // Sheet `returnFocus` invokers, ref'd on the Buttons directly:
  // `Button` forwardRefs its Pressable, and Sheet only restores focus
  // to focusable hosts.
  const deleteInvokerRef = useRef<View>(null);
  const discardInvokerRef = useRef<View>(null);

  const params = useLocalSearchParams<{ hash?: string | string[] }>();
  const hash = (Array.isArray(params.hash) ? params.hash[0] : params.hash) ?? '';
  // Route-param hash is untrusted: origin traffic is gated on a
  // conservative charset/length so dots, slashes, controls and huge
  // params never reach a Management-credential request or query key.
  // List-matched keys bypass.
  const hashIsPlausible = /^[A-Za-z0-9_-]{1,128}$/.test(hash);

  // The list observer lives only while it can answer: once the per-hash
  // read has answered for a beyond-page key, refetching up to 100 rows
  // cannot change this screen. A disabled query still returns cached data.
  const [listObserverEnabled, setListObserverEnabled] = useState(true);
  const query = useApiKeys(tier, canManage && listObserverEnabled);
  const updateKey = useUpdateApiKey(tier);
  const deleteKey = useDeleteApiKey(tier);

  const listed = useMemo(
    () => (hash ? ((query.data ?? []).find((key) => key.hash === hash) ?? null) : null),
    [hash, query.data]
  );
  /**
   * The per-hash route, asked only when the list cannot answer ("not in the
   * held page" is not "not on the account"). The predicate is named once
   * because the render branches read it too; the two must not drift.
   */
  const detailEnabled = canManage && listed === null && !query.isPending && hashIsPlausible;
  // Implausible hashes pass `''`: the hook keys its query from the hash
  // it is handed, and a multi-megabyte param would cost a megabyte
  // stringify per render and be retained as a cache key.
  const detail = useApiKey(hashIsPlausible ? hash : '', tier, detailEnabled);
  const detailNotFoundEarly = detail.error?.kind === 'not_found';
  // The list has settled when it holds data OR has errored; the
  // early-404 guard must use the same test as the render branches.
  const listSettled = query.data !== undefined || query.isError;
  const apiKey = listed ?? (detailNotFoundEarly && listSettled ? null : (detail.data ?? null));
  // Memoized on the derived title so typing dispatches no setOptions per keystroke.
  const screenTitle = apiKey ? displayName(apiKey) : '';
  const screenOptions = useMemo(() => ({ title: screenTitle }), [screenTitle]);
  // Render-phase switch: off once the per-hash read is the authority.
  if (listed === null && detail.data !== undefined && listObserverEnabled) {
    setListObserverEnabled(false);
  } else if (listed !== null && !listObserverEnabled) {
    setListObserverEnabled(true);
  }
  const queryClient = useQueryClient();
  // No root `useIsOnline`: only the pending branch consumes it.

  /* ---------------------------------------------------------- edit form -- */

  const [name, setName] = useState('');
  // The name error displays only after touch: an untouched unnamed
  // key must not greet the reader with an error. It still gates Save.
  const [nameTouched, setNameTouched] = useState(false);
  const [capMode, setCapMode] = useState<'capped' | 'uncapped'>('uncapped');
  const [capText, setCapText] = useState('');
  const [reset, setReset] = useState<ResetChoice>('never');
  const [keyDisabled, setKeyDisabled] = useState(false);
  const [capTouched, setCapTouched] = useState(false);
  const [resetTouched, setResetTouched] = useState(false);
  const [disabledTouched, setDisabledTouched] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [savedMessage, setSavedMessage] = useState(
    'Saved. OpenRouter applied the change to this key.'
  );
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteAcknowledged, setDeleteAcknowledged] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // Post-delete probe in flight: sheet stays non-dismissible, controls disabled.
  const [deleteProbePending, setDeleteProbePending] = useState(false);
  // Below-the-fold sections mount after the push transition drains.
  const belowFoldReady = useBelowFoldReady();
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * The one refresh path for every branch. Authority-aware: refetch the
   * held list when it contains this key, the per-hash read alone once it
   * has answered, both only while neither has. The `manualRefreshing`
   * latch settles via `settleOrPaused` so offline-paused pulls resolve.
   */
  const handleRefresh = useCallback(() => {
    if (manualRefreshing) return;
    // Retry-After gates per task, not blanket: each authority read is
    // skipped only inside its own named wait, keeping the other retry
    // alive; only when every task is gated does this no-op.
    const inRetryAfterWait = (error: unknown) =>
      Boolean(error) && retryAfterRemainingMs(toApiError(error)) > 0;
    const tasks: Promise<unknown>[] = [];
    if (listed !== null) {
      if (!inRetryAfterWait(query.error)) tasks.push(query.refetch());
    } else if (detail.data !== undefined) {
      if (!inRetryAfterWait(detail.error)) tasks.push(detail.refetch());
    } else {
      // `refetch()` ignores `enabled:false`, so gate on the hooks'
      // predicates: no credentialless list pull, and an implausible
      // hash never reaches a Management-credential request.
      if (canManage && !inRetryAfterWait(query.error)) tasks.push(query.refetch());
      if (hashIsPlausible && canManage && !inRetryAfterWait(detail.error)) {
        tasks.push(detail.refetch());
      }
    }
    // Zero runnable tasks still flips the latch through
    // `settleOrPaused`: the pull acknowledges and settles, firing nothing.
    setManualRefreshing(true);
    void settleOrPaused(queryClient, tasks).finally(() => setManualRefreshing(false));
  }, [manualRefreshing, listed, query, detail, queryClient, hashIsPlausible, canManage]);

  // Busy for retry buttons. A fetch paused offline is not busy
  // (`settleOrPaused` resolves it instantly); branches pass `paused`.
  const refreshBusy = manualRefreshing || query.isFetching || detail.isFetching;
  // Latest Retry-After deadline behind the authority read, scoped like
  // `handleRefresh`, for the Screen's `refreshDisabledUntil`.
  const refreshDisabledUntil =
    (listed !== null
      ? query.error
        ? (toApiError(query.error).retryAfterUntil ?? 0)
        : 0
      : detail.data !== undefined
        ? detail.error
          ? (toApiError(detail.error).retryAfterUntil ?? 0)
          : 0
        : Math.max(
            query.error ? (toApiError(query.error).retryAfterUntil ?? 0) : 0,
            detail.error ? (toApiError(detail.error).retryAfterUntil ?? 0) : 0
          )) || undefined;
  // Dirty-guard bookkeeping: prevented removal action + allow-once flag.
  const pendingRemoveActionRef = useRef<unknown>(null);
  const discardAllowedRef = useRef(false);
  // Single-flight latch for `afterDelete`.
  const afterDeleteInFlightRef = useRef(false);

  // Credential-swap reset (render-phase, so stale sheet state never
  // paints on the reconnected record): close sheets, drop the
  // acknowledgement and Saved banner, reset the form. Mutation resets
  // live in effects below (`reset()` notifies subscribers synchronously).
  // The previous-record trackers are declared here so this block can nil them.
  const [prevApiKey, setPrevApiKey] = useState<ApiKey | null>(null);
  const [prevRouteHash, setPrevRouteHash] = useState<string | null>(null);
  const [prevCredentialEpoch, setPrevCredentialEpoch] = useState(credentialEpoch);
  if (prevCredentialEpoch !== credentialEpoch) {
    setPrevCredentialEpoch(credentialEpoch);
    setConfirmingDelete(false);
    setConfirmingDiscard(false);
    setDeleteAcknowledged(false);
    // A Saved banner from the previous session must not paint here.
    setSavedAt(null);
    // Pre-disconnect edits must not resurrect against the reconnected
    // record; nil-ing the trackers forces the full-seed path below.
    setName('');
    setNameTouched(false);
    setCapMode('uncapped');
    setCapText('');
    setCapTouched(false);
    setReset('never');
    setResetTouched(false);
    setKeyDisabled(false);
    setDisabledTouched(false);
    setPrevApiKey(null);
    setPrevRouteHash(null);
  }
  // Deferred mutation resets on credential-epoch / route-hash change
  // (see `useMutationResetsOnKey`): pending mutations keep their latch,
  // so a stale error still resets on settle instead of being skipped.
  const clearPendingRemoval = useCallback(() => {
    pendingRemoveActionRef.current = null;
    discardAllowedRef.current = false;
  }, []);
  useMutationResetsOnKey(String(credentialEpoch), deleteKey, updateKey, clearPendingRemoval);
  useMutationResetsOnKey(hash, deleteKey, updateKey, clearPendingRemoval);

  // The Saved confirmation reverts itself; tear its timer down on unmount.
  useEffect(
    () => () => {
      if (savedTimer.current) clearTimeout(savedTimer.current);
    },
    []
  );

  const syncForm = useCallback((key: ApiKey) => {
    setName(key.name ?? '');
    setNameTouched(false);
    setCapTouched(false);
    setResetTouched(false);
    setDisabledTouched(false);
    const seededUncapped = !isKeyCapped(key);
    setCapMode(seededUncapped ? 'uncapped' : 'capped');
    setCapText(seededUncapped ? '' : decimalSeed(key.limit as number));
    setReset(asResetChoice(key.limit_reset));
    setKeyDisabled(key.disabled === true);
  }, []);

  const parsedCap = parseAmountInput(capText);
  const capError =
    capMode === 'capped' && (parsedCap === null || parsedCap <= 0)
      ? 'Enter a cap above $0, or choose No limit.'
      : null;
  const nameError = name.trim().length === 0 ? 'A key needs a name.' : null;
  // Only a *cleared* name blocks Save, and only when the server record
  // had a name: an unnamed key's untouched empty name is omitted from
  // the wire, and gating on it would block disabling a leaked key.
  const blockingNameError =
    nameTouched && name.trim().length === 0 && (apiKey?.name ?? '').trim().length > 0
      ? nameError
      : null;

  const nextLimit = capMode === 'uncapped' ? null : parsedCap;
  const nextReset = capMode === 'uncapped' ? 'never' : reset;

  const baselineUncapped = apiKey !== null && !isKeyCapped(apiKey);
  const baselineLimit =
    apiKey !== null && apiKey.limit !== null && apiKey.limit !== undefined && apiKey.limit > 0
      ? apiKey.limit
      : null;
  const baselineReset = baselineUncapped
    ? 'never'
    : apiKey !== null
      ? asResetChoice(apiKey.limit_reset)
      : 'never';
  // Explicit Never over an inexpressible server cadence reads clean by
  // picker comparison (both map to 'never') yet is a real choice: compare
  // wire values, touched-gated, so the save diff honours it.
  const resetDirty =
    apiKey !== null && resetTouched && RESET_TO_API[nextReset] !== (apiKey.limit_reset ?? null);
  const dirty =
    apiKey !== null &&
    (name.trim() !== (apiKey.name ?? '').trim() ||
      capMode !== (baselineUncapped ? 'uncapped' : 'capped') ||
      nextLimit !== baselineLimit ||
      nextReset !== baselineReset ||
      resetDirty ||
      keyDisabled !== (apiKey.disabled ?? false));

  // Announce the clean-to-dirty edge once (never per keystroke, never
  // during a save). The first seed is clean, so mount never announces.
  const prevDirtyRef = useRef(false);
  useEffect(() => {
    if (
      dirty &&
      !prevDirtyRef.current &&
      !updateKey.isPending &&
      Date.now() - lastSayAtRef.current > 500
    ) {
      say('Unsaved changes');
    }
    prevDirtyRef.current = dirty;
  }, [dirty, updateKey.isPending, say]);

  // Form sync on record change (render-phase adjustment, so untouched
  // fields follow the server before commit and edits in flight survive).
  // Full re-seed only for a different key; post-save re-seeding is explicit
  // in `handleSave`, so a clean-by-comparison choice is never clobbered.
  if (apiKey && apiKey !== prevApiKey) {
    setPrevApiKey(apiKey);
    if (prevRouteHash !== hash) {
      setPrevRouteHash(hash);
      // In-place param change must not carry the previous key's sheet
      // state, acknowledgement or Saved banner onto this key. Ref and
      // mutation resets are in the hash hook above (forbidden mid-render).
      setConfirmingDelete(false);
      setConfirmingDiscard(false);
      setDeleteAcknowledged(false);
      setSavedAt(null);
      syncForm(apiKey);
    } else {
      if (!nameTouched) setName(apiKey.name ?? '');
      if (!capTouched) {
        const unc = !isKeyCapped(apiKey);
        setCapMode(unc ? 'uncapped' : 'capped');
        setCapText(unc ? '' : decimalSeed(apiKey.limit as number));
      }
      if (!resetTouched) setReset(asResetChoice(apiKey.limit_reset));
      if (!disabledTouched) setKeyDisabled(apiKey.disabled === true);
    }
  }

  // Dirty guard: while dirty (or saving), intercept removal and confirm
  // the discard. Subscribed only then, so a clean screen navigates
  // normally. The pending arm stops the pop mid-PATCH, where the success
  // path would otherwise announce "Saved" over the screen underneath.
  useEffect(() => {
    if ((!dirty && !updateKey.isPending) || !navigation?.addListener) return;
    return navigation.addListener('beforeRemove', (event) => {
      if (discardAllowedRef.current) {
        discardAllowedRef.current = false;
        pendingRemoveActionRef.current = null;
        return;
      }
      event.preventDefault();
      // A save in flight is not discardable: hold the user until it settles.
      if (updateKey.isPending) {
        say('Saving…');
        return;
      }
      pendingRemoveActionRef.current = event.data?.action ?? null;
      setConfirmingDiscard(true);
    });
  }, [dirty, navigation, updateKey.isPending, say]);

  const handleKeepEditing = useCallback(() => {
    pendingRemoveActionRef.current = null;
    setConfirmingDiscard(false);
  }, []);

  const discardHandledRef = useRef(false);
  useEffect(() => {
    if (confirmingDiscard) discardHandledRef.current = false;
  }, [confirmingDiscard]);
  const handleDiscardConfirmed = useCallback(() => {
    if (discardHandledRef.current) return;
    discardHandledRef.current = true;
    const action = pendingRemoveActionRef.current;
    pendingRemoveActionRef.current = null;
    discardAllowedRef.current = true;
    setConfirmingDiscard(false);
    if (action && navigation?.dispatch) {
      navigation.dispatch(action as never);
    } else if (isFocusedRef.current) {
      // Defensive only (the listener always stores an action): never pop blindly.
      router.back();
    }
  }, [navigation]);

  const canSave = dirty && !capError && !blockingNameError && !updateKey.isPending;

  /**
   * The hash for this key's openrouter.ai link: `apiKey.hash`, else the
   * route param for list-matched records. Empty means no link is rendered.
   */
  const keyHash = apiKey?.hash ?? (hashIsPlausible ? hash : null);

  const handleSave = useCallback(() => {
    const effectiveHash = apiKey?.hash ?? (hashIsPlausible ? hash || null : null);
    // During the probe the record is already gone: saving would PATCH a ghost.
    if (!apiKey || !effectiveHash || !canSave || deleteProbePending) return;
    const input: {
      name?: string;
      limit?: number | null;
      limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
      disabled?: boolean;
    } = {};
    // Cap the submitted name here too (code points, surrogates
    // dropped): `maxLength` is only the first gate and some platforms
    // ignore it.
    if (nameTouched && name.trim() !== (apiKey.name ?? '').trim())
      input.name = capKeyNameForSubmit(name.trim(), KEY_NAME_MAX_LENGTH);
    // Per-field diffs, never a full-body rewrite: restating
    // `limit_reset` through the selector would collapse an
    // inexpressible server cadence into null, stripping a policy the
    // user never touched.
    if (capTouched && nextLimit !== baselineLimit) input.limit = nextLimit;
    if (resetTouched && RESET_TO_API[nextReset] !== (apiKey.limit_reset ?? null)) {
      input.limit_reset = RESET_TO_API[nextReset];
    }
    if (disabledTouched && keyDisabled !== (apiKey.disabled ?? false)) input.disabled = keyDisabled;
    // Disabling the connected key strands the stored credential (it
    // cannot re-enable itself), so its save must not announce a plain
    // "Saved".
    const disablingConnected = input.disabled === true && isConnectedKey(apiKey, profile);
    const successMessage = disablingConnected
      ? 'Saved. This key is disabled. If it is the key this app is connected with, this app can no longer load Management screens with it, and re-enabling it then requires openrouter.ai or another management key.'
      : 'Saved. OpenRouter applied the change to this key.';
    updateKey.mutate(
      {
        hash: effectiveHash,
        input,
      },
      {
        onSuccess: (updated) => {
          if (updated) syncForm(updated as ApiKey);
          // Announce only while mounted and focused: never speak "Saved" over another screen.
          if (!mountedRef.current || !isFocusedRef.current) return;
          void haptics.success();
          say(successMessage);
          setSavedMessage(successMessage);
          setSavedAt(Date.now());
          if (savedTimer.current) clearTimeout(savedTimer.current);
          savedTimer.current = setTimeout(() => setSavedAt(null), 2600);
        },
      }
    );
  }, [
    apiKey,
    canSave,
    name,
    nameTouched,
    capTouched,
    resetTouched,
    disabledTouched,
    nextLimit,
    baselineLimit,
    nextReset,
    keyDisabled,
    updateKey,
    hash,
    hashIsPlausible,
    syncForm,
    say,
    profile,
    deleteProbePending,
  ]);

  /* ------------------------------------------------------------ delete -- */

  const connected = apiKey ? isConnectedKey(apiKey, profile) : false;
  const reportedReset = apiKey ? unlistedReset(apiKey.limit_reset) : null;

  /**
   * Close the delete sheet unless the DELETE (or its probe) is in flight:
   * while pending there is no path that drops the sheet and pops the
   * stack from under the user when the mutation lands.
   */
  const handleCloseDelete = useCallback(() => {
    if (deleteKey.isPending || deleteProbePending) return;
    setConfirmingDelete(false);
  }, [deleteKey.isPending, deleteProbePending]);

  /**
   * Completion path shared by success and converged-404: the key no
   * longer exists either way, so an app still authenticating with it
   * must stop.
   */
  const afterDelete = useCallback(
    async (captured?: {
      epoch: number;
      label: string | null;
      tier: string | null;
      userId: string | null;
      hash: string;
    }) => {
      // Single flight: a converged re-delete must not race a second probe.
      if (afterDeleteInFlightRef.current) return;
      afterDeleteInFlightRef.current = true;
      try {
        // Deleting the held credential removes the app's own access, so
        // disconnect for real; the cache goes with it (the previous
        // account's keys must not survive sign-out).
        const sameAsCaptured = () => {
          if (captured === undefined) return true;
          const now = useCredentialStore.getState();
          return (
            now.epoch === captured.epoch &&
            (now.profile?.label ?? null) === captured.label &&
            (now.profile?.tier ?? null) === captured.tier &&
            (now.profile?.userId ?? null) === captured.userId
          );
        };
        if (connected && sameAsCaptured()) {
          // The label match is only a heuristic, so probe the stored
          // credential now the DELETE landed: still valid means a
          // same-label different key (stay connected); unauthorized
          // means this really was the connected key. Transport failure
          // is inconclusive and stays connected for the next verify.
          // The sheet stays open, non-dismissible, for the probe.
          setDeleteProbePending(true);
          let verdict: 'still-valid' | 'auth-failed' | 'inconclusive' = 'inconclusive';
          const probeController = new AbortController();
          const probeTimer = setTimeout(() => probeController.abort(), DELETE_PROBE_TIMEOUT_MS);
          try {
            await fetchKeyInfo(probeController.signal);
            verdict = 'still-valid';
          } catch (err) {
            verdict = toApiError(err).isAuthFailure ? 'auth-failed' : 'inconclusive';
          } finally {
            clearTimeout(probeTimer);
          }
          setConfirmingDelete(false);
          if (!sameAsCaptured()) {
            // Credential swapped mid-probe: not ours to disconnect.
            say('Key deleted.');
            void haptics.success();
          } else if (verdict === 'still-valid') {
            say(
              'Key deleted. This app is still connected with a different key that shares the same label.'
            );
            void haptics.success();
          } else if (verdict === 'inconclusive') {
            say('Key deleted.');
            void haptics.success();
          } else {
            await disconnect();
            // Announce only after the disconnect settles, and combine any
            // store error into the same message: two `say()` calls in one
            // turn clobber each other. Stay put only while the credential
            // is still stored (status not 'disconnected').
            const after = useCredentialStore.getState();
            if (after.status !== 'disconnected') {
              if (after.error) {
                say(after.error.message);
                void haptics.warning();
              }
              return;
            }
            if (after.error) {
              say(`Key deleted. You have been signed out. ${after.error.message}`);
              void haptics.warning();
            } else {
              say('Key deleted. You have been signed out.');
              void haptics.success();
            }
            queryClient.clear();
          }
        } else {
          setConfirmingDelete(false);
          say('Key deleted.');
          void haptics.success();
        }
        // Any unsaved edits die with the key: let this removal through the guard.
        discardAllowedRef.current = true;
        // Pop only if still on top: never pop whatever the user navigated to.
        if (mountedRef.current && isFocusedRef.current) router.back();
      } finally {
        afterDeleteInFlightRef.current = false;
        setDeleteProbePending(false);
      }
    },
    [connected, disconnect, queryClient, say]
  );

  const handleConfirmDelete = useCallback(() => {
    const effectiveHash = apiKey?.hash ?? (hashIsPlausible ? hash || null : null);
    // Handler-level belt (button disabled too): a confirm mid-PATCH would let the late save resurrect the deleted entry.
    if (
      !apiKey ||
      !effectiveHash ||
      deleteKey.isPending ||
      updateKey.isPending ||
      afterDeleteInFlightRef.current
    )
      return;
    const storeNow = useCredentialStore.getState();
    const captured = {
      epoch: storeNow.epoch,
      label: storeNow.profile?.label ?? null,
      tier: storeNow.profile?.tier ?? null,
      userId: storeNow.profile?.userId ?? null,
      hash: effectiveHash,
    };
    deleteKey.mutate(effectiveHash, {
      onSuccess: () => {
        void afterDelete(captured);
      },
      // A converged 404 (already deleted) is the outcome asked for: the
      // first reply may have been lost after the server committed.
      onError: (error) => {
        if (deleteIsConverged(error)) void afterDelete(captured);
      },
    });
  }, [apiKey, afterDelete, deleteKey, hash, hashIsPlausible, updateKey.isPending]);

  /* ------------------------------------------------------------- render -- */

  // Settled retryable-checking (checking, no profile, error retained):
  // offer a retry instead of a skeleton. Checked before the pending
  // branch, which also reports this shape; the child owns the volatile
  // subscriptions (see KeyDetailCheckingError).
  if (credentialStatus === 'checking' && profile === null && credentialHasError) {
    return <KeyDetailCheckingError />;
  }
  if (credentialPending) {
    // Pull-to-refresh acknowledges while the tier resolves; tasks stay gated until a Management credential exists.
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={refreshBusy}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={undefined}
      >
        <KeyDetailSkeleton />
      </Screen>
    );
  }
  if (credentialStatus === 'invalid' || credentialStatus === 'disconnected') {
    return (
      <Screen testID="key-detail-screen">
        <EmptyState
          title={
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
          }
          body={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key, so this key cannot be shown. Connect a different Management key to continue.'
              : 'Connect a Management key to view and edit API keys.'
          }
          action={<Button label="Back to keys" variant="secondary" onPress={handleBackToKeys} />}
        />
      </Screen>
    );
  }
  if (!canManage) {
    return (
      <Screen testID="key-detail-screen">
        <ManagementGate capability="keys.manage" />
      </Screen>
    );
  }

  /**
   * Authority order: per-hash 404 (only proof the key is gone) > other
   * per-hash failure > reads in flight (skeleton) > list failure alone >
   * settled, key in neither answer.
   */
  const detailNotFound = detail.error?.kind === 'not_found';
  const detailFailed = detail.isError && !detailNotFound;
  const listLoading = query.isPending && query.fetchStatus !== 'idle';
  // Idle-excluded for a genuinely disabled query, but included when
  // enabled this commit (fetch starts post-commit), so a beyond-page
  // cold open never flashes the no-hash verdict for one commit.
  const detailLoading = detail.isPending && (detail.fetchStatus !== 'idle' || detailEnabled);

  // The pending branch owns `useIsOnline` and picks error vs skeleton.
  if (!apiKey && (listLoading || detailLoading)) {
    return (
      <KeyDetailPendingBranch
        paused={query.fetchStatus === 'paused' || detail.fetchStatus === 'paused'}
        onRefresh={handleRefresh}
        refreshing={refreshBusy}
        retryBusy={refreshBusy}
        refreshDisabledUntil={refreshDisabledUntil}
      />
    );
  }

  if (!apiKey && detailNotFound && listSettled) {
    return (
      <Screen testID="key-detail-screen">
        <EmptyState
          title="Key not found"
          body="OpenRouter answered that this key is not on the account. It was deleted, possibly from another device — or it belongs to a different OpenRouter account than the one this app is connected to."
          action={<Button label="Back to keys" variant="secondary" onPress={handleBackToKeys} />}
        />
      </Screen>
    );
  }

  if (!apiKey && (detailFailed || query.isError)) {
    const failedRead = detailFailed ? detail : query;
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={refreshBusy}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={undefined}
      >
        <ErrorState
          error={failedRead.error as ApiError}
          onRetry={handleRefresh}
          busy={refreshBusy}
          paused={failedRead.fetchStatus === 'paused'}
        />
      </Screen>
    );
  }

  if (!apiKey) {
    // Implausible hash: a verdict about the parameter, not the account —
    // no fetch was fired for it. Otherwise there is no hash to look up.
    return (
      <Screen testID="key-detail-screen">
        <EmptyState
          title="Key not found"
          body={
            hash && !hashIsPlausible && listSettled
              ? 'This link does not carry a recognisable key identifier, so the identifier itself was not looked up. Open the key from the Keys tab.'
              : 'This screen has no hash to look up, so there is nothing to show. Open the key from the Keys tab.'
          }
          action={<Button label="Back to keys" variant="secondary" onPress={handleBackToKeys} />}
        />
      </Screen>
    );
  }

  // Every figure comes from the pure summary; the meter fraction and its caption share it.
  const keySummary = summarizeKeyUsage({
    usage: apiKey.usage,
    limit: apiKey.limit,
    limit_remaining: apiKey.limit_remaining,
  });
  const used = keySummary.limitUsed;
  const uncapped = !isKeyCapped(apiKey);
  const isDisabledKey = apiKey.disabled === true;
  const saveError = updateKey.error ? (updateKey.error as ApiError) : null;
  const deleteError = deleteKey.error ? (deleteKey.error as ApiError) : null;

  // Read-only expiry (PATCH rejects expiry edits): warning tone when past or inside 30 days.
  const expiry = expiryState(apiKey.expires_at);

  // Remaining beside the meter, clamped like the meter itself (derived
  // from the summary's clamped windowed spend, not the raw server figure).
  const clampedRemaining =
    !uncapped &&
    apiKey.limit_remaining !== null &&
    apiKey.limit_remaining !== undefined &&
    keySummary.windowedSpend !== null
      ? (apiKey.limit as number) - keySummary.windowedSpend
      : null;

  // One conditional serving claim, shared by notice, inline warning and
  // announcement: a disabled/expired/unreported key serves nothing, and an
  // expiring-soon key stops at expiry. Unreported `disabled` never reads enabled.
  const disabledUnreported = apiKey.disabled !== true && apiKey.disabled !== false;
  const uncappedServingClaim =
    isDisabledKey || disabledUnreported || expiry === 'expired'
      ? 'If this key is enabled and unexpired, OpenRouter will keep serving requests for it until the account balance runs out.'
      : expiry === 'soon'
        ? 'OpenRouter will keep serving requests for it until it expires or the account balance runs out.'
        : 'OpenRouter will keep serving requests for it until the account balance runs out.';
  const uncappedInlineText =
    isDisabledKey || disabledUnreported || expiry === 'expired' || expiry === 'soon'
      ? uncappedServingClaim
      : 'This key can spend the entire balance';
  // Same conditional for the notice's balance sentence (prospective when disabled/expired/unreported).
  const uncappedBalanceClaim =
    isDisabledKey || disabledUnreported || expiry === 'expired'
      ? 'An uncapped key would be able to spend your entire balance if it were enabled and unexpired — set a cap and a reset period below if this key is not otherwise bounded.'
      : 'An uncapped key can spend your entire balance — set a cap and a reset period below if this key is not otherwise bounded.';

  // This edit disables the connected key: warn above Save (the top notice covers deleting only).
  const disablingConnected = connected && keyDisabled && keyDisabled !== (apiKey.disabled ?? false);

  // BYOK windows only for a key that spends through BYOK; the first row
  // expands the acronym once on this screen.
  const byokWindows = [
    {
      title: 'BYOK total',
      subtitle: 'Since the key was created · spend billed to your own provider keys (BYOK)',
      value: apiKey.byok_usage,
    },
    { title: 'BYOK today', subtitle: 'Current UTC day', value: apiKey.byok_usage_daily },
    { title: 'BYOK this week', subtitle: 'Current UTC week', value: apiKey.byok_usage_weekly },
    { title: 'BYOK this month', subtitle: 'Current UTC month', value: apiKey.byok_usage_monthly },
  ].filter((row) => (row.value ?? 0) > 0);

  // Four complete strings (reported x parseable date): fragment assembly lost a period in one combination.
  const createdLabel = formatTimestamp(apiKey.created_at);
  const usageReported = apiKey.usage !== null && apiKey.usage !== undefined;
  const deleteUsageCopy =
    usageReported && createdLabel !== '—'
      ? `This key has spent ${formatMoney(apiKey.usage)} since it was created on ${createdLabel}. Usage history stays on the account; only the key itself is removed.`
      : usageReported
        ? `This key has spent ${formatMoney(apiKey.usage)}. Usage history stays on the account; only the key itself is removed.`
        : createdLabel !== '—'
          ? `Spend for this key was not reported since it was created on ${createdLabel}. Usage history stays on the account; only the key itself is removed.`
          : 'Spend for this key was not reported. Usage history stays on the account; only the key itself is removed.';

  return (
    <Screen
      testID="key-detail-screen"
      onRefresh={handleRefresh}
      refreshing={manualRefreshing || query.isRefetching || detail.isRefetching}
      refreshDisabledUntil={refreshDisabledUntil}
      refreshTitle={
        (listed !== null ? query.dataUpdatedAt : detail.dataUpdatedAt) > 0
          ? formatLastUpdated(listed !== null ? query.dataUpdatedAt : detail.dataUpdatedAt)
          : undefined
      }
    >
      <Stack.Screen options={screenOptions} />

      {/* ------------------------------------------------------ status strip */}
      <View style={{ gap: theme.spacing.sm }}>
        {/* Sr-only heading: the Stack title is not a heading-rotor stop. */}
        <Text accessibilityRole="header" style={srOnlyHeading}>
          {displayName(apiKey)}
        </Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.sm }}>
          {/* Disabled and expiry are independent: both chips can show, neither reads Active. */}
          {isDisabledKey ? <Chip label="Disabled" tone="danger" /> : null}
          {expiry === 'expired' ? (
            <Chip label="Expired" tone="danger" />
          ) : expiry === 'soon' ? (
            <Chip label="Expiring soon" tone="warning" />
          ) : null}
          {/* Active only when the server reported enabled and not expired/expiring. */}
          {apiKey.disabled === false && expiry !== 'expired' && expiry !== 'soon' ? (
            <Chip label="Active" tone="success" />
          ) : null}
          {/* No "No spend cap" chip: the meter below already states it. */}
          {uncapped ? null : <Chip label={`${formatMoney(apiKey.limit)} cap`} tone="neutral" />}
          {apiKey.is_management_key === true ? <Chip label="Management" tone="management" /> : null}
        </View>

        {/* Label caption suppressed when it repeats the nav title
            (label-only keys); shown when a real name was chosen. */}
        {apiKey.label == null || displayName(apiKey) !== apiKey.label ? (
          <Text variant="caption" tone="tertiary" tabular numberOfLines={1}>
            {apiKey.label ?? 'No label returned'}
          </Text>
        ) : null}

        <View style={{ gap: theme.spacing.xs }}>
          <ProgressMeter
            value={used}
            tone={consumptionTone(used)}
            caption={uncapped ? undefined : capMeterCaption(keySummary)}
            accessibilityLabel={uncapped ? 'No spend cap' : undefined}
            height={8}
            noLimit={uncapped}
          />
          {/* Below-track line: remaining figure, or "Spend unreported".
              No line when the caption above already states spend vs cap. */}
          {uncapped ? (
            <Text variant="caption" tone="tertiary" tabular>
              {apiKey.usage === null || apiKey.usage === undefined
                ? 'Spend unreported'
                : `${formatMoney(apiKey.usage)} spent`}
            </Text>
          ) : clampedRemaining !== null ? (
            <Text variant="caption" tone="tertiary" tabular>
              {`${formatMoney(clampedRemaining)} remaining`}
            </Text>
          ) : used === null ? (
            <Text variant="caption" tone="tertiary" tabular>
              Spend unreported
            </Text>
          ) : null}
        </View>

        <FreshnessNote
          timestamp={(listed !== null ? query.dataUpdatedAt : detail.dataUpdatedAt) || null}
          suffix=""
          error={
            listed !== null
              ? query.data !== undefined && query.isError
                ? toApiError(query.error)
                : null
              : detail.data !== undefined && detail.isError
                ? toApiError(detail.error)
                : null
          }
        />
      </View>

      {/* At most one notice: connected > uncapped > disabled; losers ride their chips. */}
      {connected ? (
        <Notice
          tone="info"
          title="This looks like the key this app is connected with"
          body="It shares the redacted label of the connected key. If it is that key, deleting it signs the app out and every screen that needs a Management key stops loading until a new key is entered."
        />
      ) : uncapped ? (
        <Notice
          tone="warning"
          title="This key has no spend cap"
          body={`${uncappedServingClaim} ${uncappedBalanceClaim}`}
        />
      ) : isDisabledKey ? (
        <Notice
          tone="warning"
          title="This key is disabled"
          body={
            expiry === 'expired'
              ? 'Every request made with it is rejected before it reaches a provider. Re-enabling it alone will not restore access, because this key has expired and expiry cannot be changed here. OpenRouter records this state as “disabled” on the key.'
              : 'Every request made with it is rejected before it reaches a provider. Re-enabling it restores access immediately, with no other change. OpenRouter records this state as “disabled” on the key.'
          }
        />
      ) : null}

      {/* ------------------------------------------------------------- edit */}
      <Section gap={theme.spacing.md}>
        <SectionHeader
          title="Edit"
          action={
            dirty ? (
              <Text variant="captionStrong" tone="warning">
                Unsaved changes
              </Text>
            ) : (
              // Reserved slot at the same height so the header does not jump when Unsaved appears.
              <Text
                variant="captionStrong"
                testID="unsaved-changes-placeholder"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={{ minHeight: captionStrongHeight }}
              >
                {''}
              </Text>
            )
          }
        />

        <TextField
          label="Name"
          autoCapitalize="words"
          maxLength={KEY_NAME_MAX_LENGTH}
          value={name}
          onChangeText={(text) => {
            setName(text);
            setNameTouched(true);
          }}
          placeholder={NAME_PLACEHOLDER}
          hint={NAME_HINT}
          error={blockingNameError}
          disabled={updateKey.isPending || deleteProbePending}
        />

        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="overline" tone="tertiary">
            Spend cap
          </Text>
          <Segmented
            options={CAP_MODE_OPTIONS}
            value={capMode}
            onChange={(next) => {
              setCapMode(next);
              setCapTouched(true);
              if (next === 'uncapped') {
                lastSayAtRef.current = Date.now();
                say(`Warning: ${uncappedInlineText}`);
              }
            }}
            accessibilityLabel="Spend cap"
            disabled={updateKey.isPending || deleteProbePending}
          />
          {/* Inline warning only when the top notice does not already say
              it: after the user chose No limit, or when connected outranks it. */}
          {capMode === 'uncapped' && (capTouched || connected) ? (
            <View
              style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm }}
              accessible
              accessibilityLabel={`Warning: ${uncappedInlineText}`}
            >
              <Icon name="warning" size={16} color={theme.colors.warning} />
              <Text variant="caption" tone="secondary" style={{ flexShrink: 1 }}>
                {uncappedInlineText}
              </Text>
            </View>
          ) : null}
        </View>

        {capMode === 'capped' ? (
          <TextField
            label="Cap amount (USD)"
            leading={
              <Text
                variant="bodyStrong"
                tone="tertiary"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                $
              </Text>
            }
            // Above any legitimate entry; the slice covers platforms ignoring maxLength.
            maxLength={32}
            value={capText}
            onChangeText={(text) => {
              setCapText(text.slice(0, 32));
              setCapTouched(true);
            }}
            placeholder="e.g. 25"
            keyboardType="decimal-pad"
            error={capError}
            disabled={updateKey.isPending || deleteProbePending}
            // While the picker reads Never over a reported cadence, the hint
            // carries the cadence verbatim instead of the generic caption.
            hint={`OpenRouter rejects requests once the cap is reached.${
              reportedReset && reset === 'never'
                ? ` OpenRouter reports this cap as resetting ${reportedReset}.`
                : ''
            }`}
            footer={
              // Always rendered at caption height so the echo does not shift fields below.
              <Text variant="caption" tone="tertiary" style={{ minHeight: captionHeight }}>
                {parsedCap !== null ? '= ' + formatMoney(parsedCap, { compact: false }) : ''}
              </Text>
            }
          />
        ) : null}

        {capMode === 'capped' ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              Reset period
            </Text>
            <Segmented
              options={RESET_OPTIONS}
              value={reset}
              onChange={(next) => {
                setReset(next);
                setResetTouched(true);
                // Picking Never over an inexpressible cadence inserts a
                // consequence below: announce it (and stamp like uncapped).
                if (reportedReset && next === 'never') {
                  lastSayAtRef.current = Date.now();
                  say(
                    'Warning: The options above cannot express that cadence, so saving will set it to no reset period.'
                  );
                }
              }}
              accessibilityLabel="Cap reset period"
              disabled={updateKey.isPending || deleteProbePending}
            />
            {/* Suppressed while the hint carries the verbatim cadence. */}
            {reportedReset && reset === 'never' ? null : (
              <Text variant="caption" tone="tertiary">
                {resetCaption(reset)}
              </Text>
            )}
            {reportedReset && resetTouched && reset === 'never' ? (
              // Consequence only: the hint above already states the cadence.
              <Text variant="caption" tone="warning">
                The options above cannot express that, so saving will set it to no reset period.
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Boxed like its TextField/Segmented siblings. */}
        <RowGroup>
          <ToggleRow
            label="Disabled"
            detail={
              connected
                ? 'This looks like the key this app is connected with (same redacted label). If it is the connected key, disabling it signs the app out, and this app cannot re-enable it — re-enabling then requires openrouter.ai or another management key.'
                : 'Rejects every request made with this key, without deleting it. Reversible.'
            }
            value={keyDisabled}
            onToggle={(v) => {
              setKeyDisabled(v);
              setDisabledTouched(true);
              if (v && connected) {
                lastSayAtRef.current = Date.now();
                say(
                  'Warning: Disabling this key looks like it would sign the app out. If it is the connected key, this app cannot re-enable it — re-enabling then requires openrouter.ai or another management key.'
                );
              }
            }}
            tone="danger"
            disabled={updateKey.isPending || deleteProbePending}
          />
        </RowGroup>

        {saveError ? <ErrorState error={saveError} compact announceOnMount /> : null}

        {/* Disabling the connected key cannot be undone from inside the
            app: the consequence sits directly above Save. */}
        {disablingConnected ? (
          <Notice
            tone="danger"
            title="Disabling this key may sign the app out"
            body="If this is the connected key, every Management screen stops loading and this app cannot re-enable the key with the disabled secret — after saving, re-enable it from openrouter.ai or with another management key."
          />
        ) : null}

        <Button
          ref={discardInvokerRef}
          label="Save changes"
          block
          onPress={handleSave}
          disabled={!canSave || deleteProbePending}
          loading={updateKey.isPending}
          accessibilityHint={
            !dirty
              ? 'No changes to save'
              : blockingNameError
                ? 'Enter a name to save'
                : capError
                  ? 'Fix the cap amount to save'
                  : 'Applies your changes to this key'
          }
        />

        {/* Always rendered at caption height so the confirmation does not push content down. */}
        <Text
          variant="caption"
          tone="success"
          center
          testID="saved-confirmation"
          accessibilityElementsHidden={!savedAt}
          importantForAccessibility={savedAt ? undefined : 'no-hide-descendants'}
          style={{ minHeight: captionHeight }}
        >
          {savedAt ? savedMessage : ''}
        </Text>
      </Section>

      {/* Below the fold: mounts only once the transition drains. The
          discard sheet stays mounted (the form above can invoke it). */}
      {belowFoldReady ? (
        <>
          {/* ------------------------------------------------------------ facts */}
          <Section gap={theme.spacing.sm}>
            <SectionHeader title="Usage by window" />
            <RowGroup>
              {[
                { title: 'Total', subtitle: 'Since the key was created', value: apiKey.usage },
                { title: 'Today', subtitle: 'Current UTC day', value: apiKey.usage_daily },
                { title: 'This week', subtitle: 'Current UTC week', value: apiKey.usage_weekly },
                { title: 'This month', subtitle: 'Current UTC month', value: apiKey.usage_monthly },
              ].map((row) => (
                <ListRow
                  key={row.title}
                  title={row.title}
                  subtitle={row.subtitle}
                  value={formatMoney(row.value)}
                />
              ))}
              {byokWindows.map((row) => (
                <ListRow
                  key={row.title}
                  title={row.title}
                  subtitle={row.subtitle}
                  value={formatMoney(row.value ?? 0)}
                />
              ))}
            </RowGroup>
          </Section>

          {/* Remounts per account and key, so no other key's rows can linger. */}
          {keyHash ? (
            <KeySpendBreakdown key={`${credentialEpoch}:${keyHash}`} keyHash={keyHash} />
          ) : null}

          {/* Facts only: label/status/name are carried by the strip and form above. */}
          <Section gap={theme.spacing.sm}>
            <SectionHeader title="Key" />
            <RowGroup>
              <ListRow title="Type" value={keyTypeLabel(apiKey)} />
              <ListRow
                title="Expiry"
                value={apiKey.expires_at ? formatTimestamp(apiKey.expires_at) : 'No expiry'}
                valueTone={
                  expiry === 'expired' ? 'danger' : expiry === 'soon' ? 'warning' : 'secondary'
                }
                detail={
                  expiry === 'expired' ? 'Expired' : expiry === 'soon' ? 'Expiring soon' : undefined
                }
              />
              {uncapped ? null : (
                <ListRow
                  title="Include BYOK spend in this cap"
                  subtitle="Whether spend billed to your own provider keys (BYOK) counts toward this cap"
                  value={onOff(apiKey.include_byok_in_limit)}
                  valueTone={
                    apiKey.include_byok_in_limit === null ||
                    apiKey.include_byok_in_limit === undefined
                      ? 'tertiary'
                      : 'secondary'
                  }
                />
              )}
              <ListRow title="Created" value={formatTimestamp(apiKey.created_at)} />
              <ListRow title="Last updated" value={formatTimestamp(apiKey.updated_at)} />
              {/* The key's own page: the one place it can be revoked. */}
              {keyHash ? (
                <ListRow
                  external
                  title="Open this key on openrouter.ai"
                  subtitle="Revoke it, or see it in the account's key list"
                  navigates
                  onPress={() =>
                    void openExternalOrSay(
                      openRouterKeyUrl(keyHash),
                      say,
                      openRouterKeyUrl(keyHash)
                    )
                  }
                  accessibilityHint="Opens this key's page on openrouter.ai in your browser"
                />
              ) : null}
            </RowGroup>
          </Section>

          {/* ---------------------------------------------------------- danger -- */}
          <Section gap={theme.spacing.sm}>
            <SectionHeader title="Danger zone" />
            <Notice
              tone="danger"
              title="Deleting a key cannot be undone"
              body="There is no restore, no archive, and no way to read the key back. Deletion takes effect on the account immediately, not on the next sync."
            />
            {/* While the sheet is open it shows the failure itself. */}
            {deleteError && !confirmingDelete ? <ErrorState error={deleteError} compact /> : null}
            <Button
              ref={deleteInvokerRef}
              label={`Delete ${displayName(apiKey)}`}
              variant="destructive"
              block
              leading={<Icon name="delete" size={16} />}
              // Disabled mid-save too (the handler guards as well).
              disabled={updateKey.isPending || deleteProbePending}
              onPress={() => {
                if (updateKey.isPending || deleteProbePending) return;
                // A failure from the last attempt is not evidence about this one.
                deleteKey.reset();
                setDeleteAcknowledged(false);
                setConfirmingDelete(true);
              }}
              accessibilityHint={
                deleteProbePending
                  ? 'Deleting — please wait'
                  : updateKey.isPending
                    ? 'Wait for the save to finish before deleting this key'
                    : 'Opens a confirmation before permanently deleting this key'
              }
            />
            <Button
              label="Manage keys on openrouter.ai"
              variant="secondary"
              size="sm"
              onPress={() => void openExternalOrSay(KEYS_URL, say, 'openrouter.ai/settings/keys')}
              leading={<Icon name="external" size={14} />}
              style={{ alignSelf: 'flex-start' }}
            />
          </Section>

          <Sheet
            visible={confirmingDelete}
            testID="delete-key-sheet"
            onRequestClose={handleCloseDelete}
            onBackRequest={handleCloseDelete}
            onBlockedBack={() =>
              say('Deletion in progress — please wait. Use “Keep the key” once it settles.')
            }
            dismissible={!deleteKey.isPending && !deleteProbePending}
            returnFocus={{ ref: deleteInvokerRef, label: `Delete ${displayName(apiKey)}` }}
            title={`Delete ${displayName(apiKey)}?`}
            subtitle="This cannot be undone"
          >
            {connected ? (
              <>
                {/* One danger slab for the gating fact; clients-fail demoted
                    to a caption so the confirm stays above the fold. */}
                <Notice
                  tone="danger"
                  title="This looks like the key this app is connected with"
                  body="It shares the redacted label of the connected key. If it is that key, deleting it signs this app out immediately, and screens that need a Management key stop loading until you connect a new one."
                />
                {/* Sign-out acknowledgement gates Delete for the connected key. */}
                <RowGroup borderTone="borderStrong">
                  <ToggleRow
                    label="I understand this may sign the app out if this is the connected key"
                    value={deleteAcknowledged}
                    onToggle={setDeleteAcknowledged}
                    tone="danger"
                  />
                </RowGroup>
                <Text variant="caption" tone="secondary">
                  Every client using this key will start failing. The key is invalid the moment
                  OpenRouter accepts the deletion. Any app, script, CI job or server still holding
                  it gets 401 Unauthorized on its next request and must be given a new key.
                </Text>
              </>
            ) : (
              <Notice
                tone="danger"
                title="Every client using this key will start failing"
                body="The key is invalid the moment OpenRouter accepts the deletion. Any app, script, CI job or server still holding it gets 401 Unauthorized on its next request and must be given a new key."
              />
            )}
            <Text variant="caption" tone="secondary">
              {deleteUsageCopy}
            </Text>
            {/* The failure must be readable while the sheet is open. */}
            {deleteError ? <ErrorState error={deleteError} compact announceOnMount /> : null}
            {/* Stacked, safe action first: solid danger confirm against
                the neutral Keep, both disabled while the DELETE is in flight. */}
            <View style={{ gap: theme.spacing.sm }}>
              <Button
                label="Keep the key"
                variant="secondary"
                block
                disabled={deleteKey.isPending || deleteProbePending}
                onPress={handleCloseDelete}
              />
              <Button
                label="Delete permanently"
                variant="destructive"
                filledDanger
                block
                disabled={(connected && !deleteAcknowledged) || deleteProbePending}
                onPress={handleConfirmDelete}
                loading={deleteKey.isPending || deleteProbePending}
                accessibilityHint={
                  deleteProbePending
                    ? 'Deleting — please wait'
                    : connected && !deleteAcknowledged
                      ? 'Turn on the switch above to enable deletion. Permanently deletes this key and may sign you out if it is the connected key.'
                      : 'Permanently deletes this key. This cannot be undone.'
                }
              />
            </View>
          </Sheet>
        </>
      ) : null}

      <Sheet
        visible={confirmingDiscard}
        testID="discard-changes-sheet"
        onRequestClose={handleKeepEditing}
        returnFocus={{ ref: discardInvokerRef, label: 'Save changes' }}
        title="Discard changes to this key?"
        subtitle="Your edits have not been saved"
      >
        <Text variant="body" tone="secondary">
          The name, spend cap, reset period and disabled state on this screen will return to their
          saved values.
        </Text>
        <View style={{ gap: theme.spacing.sm }}>
          <Button label="Keep editing" variant="secondary" block onPress={handleKeepEditing} />
          <Button
            label="Discard changes"
            variant="destructive"
            filledDanger
            block
            onPress={handleDiscardConfirmed}
          />
        </View>
      </Sheet>
    </Screen>
  );
}
