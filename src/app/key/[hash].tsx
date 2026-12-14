/**
 * One API key: its current state, its edit form, and its deletion.
 *
 * Two constraints shape this screen more than any other:
 *
 *   1. **The cap field must be honest.** An empty spend-cap field means "no
 *      limit", never "$0". OpenRouter treats `limit: null` as unlimited, and a
 *      screen that quietly sent `0` would look like it capped the key while
 *      actually presenting a value the user never chose. The form therefore has
 *      an explicit No limit / Set a cap choice (a Segmented radio group, so the
 *      choice is announced to screen readers, not just coloured), and $0 is
 *      rejected rather than silently reinterpreted.
 *
 *   2. **Deletion is permanent and it is remote.** `DELETE /api/v1/keys/{hash}`
 *      has no undo, and every client holding the secret starts failing with 401
 *      on its next request. The confirmation says that in plain words before the
 *      request is made, says something stronger when the key being deleted is
 *      the one this app is currently connected with — because that deletes the
 *      app's own ability to load anything — and cannot be dismissed while the
 *      DELETE is in flight.
 *
 * Hierarchy (keys-models#4): a compact status strip (chips + label + spend
 * meter) and at most ONE status notice — connected > uncapped > disabled, the
 * rest carried by their chips — then the Edit form immediately, then the facts
 * (usage windows, key facts) below the fold. The previous layout stacked three
 * simultaneous notices and a duplicated facts card above the form, so the job
 * this screen exists for started below the fold. Unsaved edits are guarded
 * (keys-models#15): leaving while dirty presents a discard confirmation.
 *
 * Data comes from `useApiKeys` (the same cache entry the keys tab fills, so an
 * edit is visible here the moment it saves), falling back to the per-hash
 * `useApiKey` route when the key is beyond the list page held. Pull-to-refresh
 * refetches both (keys-models#7).
 *
 * Only the fields `PATCH /api/v1/keys/{hash}` accepts are editable here. The
 * update route is narrower than the create route — it has no `expires_at`,
 * `workspace_id` or `external`, and answers `400` to a body carrying one — so
 * the form is typed to the update body and cannot grow an unsavable control.
 * Expiry is therefore shown read-only in the facts (keys-models#14).
 *
 * Key-domain form logic (reset options, display name, meter caption, capped
 * check) lives in `components/keys/keyForm`, shared with the Keys tab
 * (keys-models#16); this screen keeps only what is specific to it: the
 * connected-key match, the unlisted-reset-cadence note, and the tri-state flag
 * reading.
 */

import { openExternalOrSay } from '../../lib/external';
import { useQueryClient } from '@tanstack/react-query';
import { router, Stack, useIsFocused, useLocalSearchParams, useNavigation } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, View, type TextStyle } from 'react-native';

import { Icon } from '../../components/ui/Icon';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ManagementGate } from '../../components/ManagementGate';
import {
  CAP_MODE_OPTIONS,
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
import { ApiError, toApiError } from '../../lib/api/errors';
import type { ApiKey, LimitReset } from '../../lib/api/schemas';
import { expiryState, formatLastUpdated, formatTimestamp } from '../../lib/format/dates';
import { formatMoney, formatPercent, parseAmountInput } from '../../lib/format/numbers';
import { openRouterKeyUrl } from '../../lib/legal';
import type { CredentialProfile } from '../../lib/storage/vault';
import { useIsOnline } from '../../hooks/useTabWarm';
import {
  useCan,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
} from '../../state/credential';
import { haptics, useTheme } from '../../theme/ThemeProvider';

/* --------------------------------------------------------------- helpers -- */

type ResetChoice = (typeof RESET_OPTIONS)[number]['value'];

/**
 * The reported cadence, when it is one the selector cannot express.
 *
 * The wire type is an open string, so a cadence the app does not know about
 * ("yearly") must not be silently rendered as "Never" — that asserts a limit
 * policy the server never set. It maps to `never` for the *selector* (via
 * `asResetChoice`) and is surfaced verbatim beside it as read-only text.
 */
function unlistedReset(value: LimitReset): string | null {
  if (value === null || value === undefined || value === '') return null;
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? null : value;
}

/**
 * Is this the key the app is currently holding?
 *
 * The vault deliberately keeps only the redacted label and the tier — never the
 * raw secret and never the hash — so the match is made on the label OpenRouter
 * returns for the key, cross-checked against the tier. It is a label comparison
 * and it is treated as such: if the labels are equal we say the key *appears* to
 * be the connected one, because over-claiming here would either sign the user
 * out unnecessarily or hide a real disconnection.
 */
function isConnectedKey(key: ApiKey, profile: CredentialProfile | null): boolean {
  if (!profile || !key.label) return false;
  // The tier is the cross-check the doc comment promises: two keys on one
  // account can share a redacted label shape, and only a regular key can be
  // the app's connected inference credential.
  if ((key.is_management_key === true) !== (profile.tier === 'management')) return false;
  return key.label === profile.label;
}

function keyTypeLabel(key: ApiKey): string {
  return key.is_management_key === true ? 'Management key' : 'Inference key';
}

/**
 * A tri-state boolean, because OpenRouter's optional flags are genuinely
 * tri-state: `true`, `false`, and absent. Reading an absent flag as `false`
 * and rendering "Off" is a claim the API never made — it says this screen used
 * to make, on a field (`include_usage`) that does not exist on the route at
 * all, so it always read as absent and always said "Off".
 */
function onOff(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return 'Not reported';
  return value ? 'On' : 'Off';
}

/**
 * The slice of the navigation prop the dirty guard uses. Typed structurally
 * rather than via the generic `NavigationProp` because expo-router's
 * `useNavigation` is unparameterised here and the guard only needs the
 * `beforeRemove` listener pair.
 *
 * Why not `usePreventRemove`? It is not exported from the `expo-router` top
 * level in SDK 57 (verified against its `build/exports.d.ts` — the hook lives
 * in the vendored react-navigation core), so the guard is the documented
 * `beforeRemove` equivalent: prevent the removal, present the confirmation,
 * and dispatch the stored action once the user discards.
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
 * Web-only permanently mounted polite live region (connect.tsx precedent):
 * RNW's `announceForAccessibility` is an empty stub, so web announcements
 * ride this sr-only node's text changes instead. Null on native, where
 * `announce()` speaks — one mechanism per platform, never both. Mounted in
 * EVERY return branch of the screen below: an announcement fired in a branch
 * whose region is not yet mounted (the deleted-key announcement lands just
 * before `router.back()` unmounts) would set a message no node carries.
 */
const liveRegionSrOnly: TextStyle = {
  position: 'absolute',
  width: 1,
  height: 1,
  left: -9999,
  top: 0,
  opacity: 0,
  overflow: 'hidden',
};

function KeyDetailLiveRegion({ message }: { message: string }) {
  if (Platform.OS !== 'web') return null;
  return (
    <Text accessibilityLiveRegion="polite" style={liveRegionSrOnly} testID="key-detail-live-region">
      {message}
    </Text>
  );
}

/* --------------------------------------------------------------- screen -- */

/**
 * The one loading shape for this screen, shared by the credential-pending
 * and data-loading branches so the geometry never shifts when the
 * credential resolves mid-load. It mirrors the real top box for box: the
 * wrapping chip row (pills), the one-line label, the meter's
 * caption-over-8dp-track, the freshness line bare on the page, then the
 * labelled fields at their real height (the TextField block is its
 * overline + gap + 48dp-minimum row — ~66dp end to end, which the field
 * bars below reproduce rather than undershooting at 44).
 */
function KeyDetailSkeleton() {
  const theme = useTheme();
  return (
    <SkeletonPulse style={{ gap: theme.spacing.md }}>
      <View style={{ gap: theme.spacing.sm }}>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.sm }}>
          <Skeleton width={76} height={24} radius={theme.radius.pill} />
          <Skeleton width={104} height={24} radius={theme.radius.pill} />
          <Skeleton width={88} height={24} radius={theme.radius.pill} />
        </View>
        <Skeleton width="55%" height={theme.type.caption.lineHeight} />
        <View style={{ gap: theme.spacing.xs }}>
          <Skeleton width="45%" height={theme.type.caption.lineHeight} />
          <Skeleton width="100%" height={8} />
        </View>
        <Skeleton width="40%" height={theme.type.caption.lineHeight} />
      </View>
      {[0, 1].map((i) => (
        <View key={i} style={{ gap: theme.spacing.xs }}>
          <Skeleton width="30%" height={theme.type.overline.lineHeight} />
          <Skeleton width="100%" height={64} radius={theme.radius.sm} />
        </View>
      ))}
    </SkeletonPulse>
  );
}

export default function KeyDetailScreen() {
  const theme = useTheme();
  const tier = useCredentialTier();
  const canManage = useCan('keys.manage');
  const profile = useCredentialStore((s) => s.profile);
  const disconnect = useCredentialStore((s) => s.disconnect);
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const isFocused = useIsFocused();
  const isFocusedRef = React.useRef(isFocused);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    isFocusedRef.current = isFocused;
    return () => {
      isFocusedRef.current = false;
    };
  }, [isFocused]);
  React.useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );
  const navigation = useNavigation() as unknown as NavigationLike | null | undefined;

  // Web speech (connect.tsx precedent): RNW's announceForAccessibility is an
  // empty stub, so every announcement here also sets the permanently mounted
  // sr-only live region (`KeyDetailLiveRegion`, present in every return
  // branch below). Native renders no region, so `say` must not write state
  // there: the write alone re-rendered the whole screen for an invisible
  // node, while `announce` speaks immediately on its own. On web, re-sending
  // the identical string leaves the DOM unchanged and browsers fire no
  // second announcement, so a repeat clears the region first and re-sets the
  // message next frame to force a mutation.
  const [liveMessage, setLiveMessage] = useState('');
  const liveMessageRef = useRef('');
  const sayRepeatTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (sayRepeatTimerRef.current) clearTimeout(sayRepeatTimerRef.current);
    },
    []
  );
  const say = useCallback((msg: string) => {
    if (Platform.OS !== 'web') {
      announce(msg);
      return;
    }
    announce(msg);
    if (sayRepeatTimerRef.current) {
      clearTimeout(sayRepeatTimerRef.current);
      sayRepeatTimerRef.current = null;
    }
    if (msg === liveMessageRef.current) {
      liveMessageRef.current = '';
      setLiveMessage('');
      sayRepeatTimerRef.current = setTimeout(() => {
        sayRepeatTimerRef.current = null;
        liveMessageRef.current = msg;
        setLiveMessage(msg);
      }, 50);
      return;
    }
    liveMessageRef.current = msg;
    setLiveMessage(msg);
  }, []);

  // Busy state for an explicit retry from the checking-error gate below
  // (usage.tsx precedent). The store's `isRevalidating` only covers a probe
  // against an *already connected* credential; a first check never sets it,
  // so keying the retry button off it alone left the button enabled with no
  // progress while the probe ran — and the next tap claimed a fresh
  // supersession token over the one in flight.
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
      if (mountedRef.current) setCredentialRetrying(false);
    }
  }, [verifyCredential]);
  const credentialBusy = credentialRetrying || credentialVerifying;

  // Timestamp guard for the bare "Back to keys" pops: a double-tap (or a
  // press that lands while the pop animation is still running) must not pop
  // twice and strand the user a screen too far back. Timestamp-based rather
  // than a latch (cf. `discardHandledRef` below): a no-op back at a root
  // deep link — where there is nothing to pop — must not wedge the guard, so
  // the window simply expires.
  const lastBackRef = useRef(0);
  const handleBackToKeys = useCallback(() => {
    const now = Date.now();
    if (now - lastBackRef.current < 600) return;
    lastBackRef.current = now;
    router.back();
  }, []);

  // Sheet `returnFocus` invokers: the Delete button that opens the delete
  // sheet, and the Save button focus should land on when the discard sheet
  // closes back into the form ("Keep editing"). Held on wrapper Views —
  // `Button` takes no ref — which is all `Sheet` needs: it resolves the node
  // with `findNodeHandle` and speaks the label where focus cannot move.
  const deleteInvokerRef = useRef<View>(null);
  const discardInvokerRef = useRef<View>(null);

  const params = useLocalSearchParams<{ hash?: string | string[] }>();
  const hash = (Array.isArray(params.hash) ? params.hash[0] : params.hash) ?? '';
  // A route-param hash is untrusted input — any string can deep-link here.
  // The documented shape is 64 lowercase hex, but rather than betting the
  // screen on the server's exact format, origin-fetched traffic (the
  // per-hash read, the PATCH/DELETE fallback, the external link) is gated
  // on a conservative charset/length: dots (path normalisation), slashes,
  // controls and multi-megabyte params never reach a Management-credential
  // request or a query key. A key matched out of the list keeps its
  // list-matched bypass (`listed` / `apiKey.hash` below).
  const hashIsPlausible = /^[A-Za-z0-9_-]{1,128}$/.test(hash);

  // The list observer only needs to live while it can still answer. Once
  // the per-hash read has answered and the key is known to be beyond the
  // held list page (`listed === null` with detail data in hand), keeping
  // the list subscribed costs a 5-minute-interval / on-focus / on-tab-return
  // GET /keys page (up to 100 rows parsed on the JS thread) for the whole
  // editing session — for a result that cannot change this screen. The
  // observer is switched off below (render-phase, like the form sync);
  // a disabled query still returns its cached data, so `listed` keeps
  // computing, and the cold mount still resolves it before the switch.
  const [listObserverEnabled, setListObserverEnabled] = useState(true);
  const query = useApiKeys(tier, canManage && listObserverEnabled);
  const updateKey = useUpdateApiKey(tier);
  const deleteKey = useDeleteApiKey(tier);

  const listed = useMemo(
    () => (hash ? ((query.data ?? []).find((key) => key.hash === hash) ?? null) : null),
    [hash, query.data]
  );
  /**
   * The per-hash route, asked only when the list cannot answer.
   *
   * `GET /keys` is one offset page with no documented size (see the keys tab),
   * so "not in the page I hold" is not "not on the account". The list is still
   * preferred when it *does* hold the record: an edit made on this screen is
   * therefore visible here immediately, from the cache the mutation already
   * invalidated, instead of after a second round trip.
   */
  const detail = useApiKey(
    hash,
    tier,
    canManage && listed === null && !query.isPending && hashIsPlausible
  );
  const detailNotFoundEarly = detail.error?.kind === 'not_found';
  // The list has *settled* when it holds data OR has errored. The early-404
  // ghost guard must use this same test the render branches use: keying it
  // on `data !== undefined` alone left a hole where the list failed with no
  // cached data, the per-hash 404 was ignored, and the retained record
  // rendered as a live, editable form for a key that no longer exists.
  const listSettled = query.data !== undefined || query.isError;
  const apiKey = listed ?? (detailNotFoundEarly && listSettled ? null : (detail.data ?? null));
  // Render-phase list-observer switch (see `listObserverEnabled` above):
  // off once the per-hash read is the authority, back on if the held list
  // turns out to contain this key after all.
  if (listed === null && detail.data !== undefined && listObserverEnabled) {
    setListObserverEnabled(false);
  } else if (listed !== null && !listObserverEnabled) {
    setListObserverEnabled(true);
  }
  const queryClient = useQueryClient();
  const online = useIsOnline();

  /* ---------------------------------------------------------- edit form -- */

  const [name, setName] = useState('');
  // The name error is *displayed* only after the user has touched the field:
  // an unnamed (label-only) key is the common case, and greeting the reader
  // with a red "A key needs a name." — announced aloud by the shared
  // TextField — for a field they have not edited is a false alarm. The
  // internal `nameError` still gates Save either way.
  const [nameTouched, setNameTouched] = useState(false);
  const [capMode, setCapMode] = useState<'capped' | 'uncapped'>('uncapped');
  const [capText, setCapText] = useState('');
  const [reset, setReset] = useState<ResetChoice>('never');
  const [keyDisabled, setKeyDisabled] = useState(false);
  const [capTouched, setCapTouched] = useState(false);
  const [resetTouched, setResetTouched] = useState(false);
  const [disabledTouched, setDisabledTouched] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteAcknowledged, setDeleteAcknowledged] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * The one refresh path for every branch of this screen: pull-to-refresh
   * on a settled record and every ErrorState retry alike.
   *
   * Authority-aware, because refetching a read that cannot change the
   * screen is wasted work on a $150 phone: the held list when it contains
   * this key, the per-hash read alone once it has answered for a
   * beyond-the-page key, and both only while neither has answered. The
   * `manualRefreshing` latch runs through `settleOrPaused` so an
   * offline-paused refetch resolves the latch instead of hanging — and
   * every retry goes through here, so the latch is actually set by the
   * retries that display it (the error branches previously called
   * `refetch()` directly while reading a latch only this screen's
   * pull-to-refresh ever set, so retries showed no busy state at all and
   * repeat taps restarted the fetch).
   */
  const handleRefresh = useCallback(() => {
    if (manualRefreshing) return;
    setManualRefreshing(true);
    const tasks: Promise<unknown>[] = [];
    if (listed !== null) {
      tasks.push(query.refetch());
    } else if (detail.data !== undefined) {
      tasks.push(detail.refetch());
    } else {
      tasks.push(query.refetch());
      tasks.push(detail.refetch());
    }
    void settleOrPaused(queryClient, tasks).finally(() => setManualRefreshing(false));
  }, [manualRefreshing, listed, query, detail, queryClient]);

  // Busy for the error branches' retry buttons: the latch, any live fetch,
  // or a fetch paused offline (which `settleOrPaused` resolves instantly,
  // so without the paused term an offline "Try again" paints no busy state
  // and invites repeat taps against a dead network).
  const refreshBusy =
    manualRefreshing ||
    query.isFetching ||
    detail.isFetching ||
    query.fetchStatus === 'paused' ||
    detail.fetchStatus === 'paused';
  // Dirty-guard bookkeeping: the removal action we prevented, and the
  // allow-once flag that lets the confirmed dispatch through the same listener.
  const pendingRemoveActionRef = useRef<unknown>(null);
  const discardAllowedRef = useRef(false);

  // The "Saved" confirmation reverts itself. The timer is cleared before it is
  // re-armed, but nothing tore it down on unmount, so backing out of the screen
  // inside those 2.6s left a live timer pointing at a component that is gone.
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
    const seededUncapped = !(key.limit !== null && key.limit !== undefined && key.limit > 0);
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

  const nextLimit = capMode === 'uncapped' ? null : parsedCap;
  const nextReset = capMode === 'uncapped' ? 'never' : reset;

  const baselineUncapped =
    apiKey !== null && !(apiKey.limit !== null && apiKey.limit !== undefined && apiKey.limit > 0);
  const baselineLimit =
    apiKey !== null && apiKey.limit !== null && apiKey.limit !== undefined && apiKey.limit > 0
      ? apiKey.limit
      : null;
  const baselineReset = baselineUncapped
    ? 'never'
    : apiKey !== null
      ? asResetChoice(apiKey.limit_reset)
      : 'never';
  const dirty =
    apiKey !== null &&
    (name.trim() !== (apiKey.name ?? '').trim() ||
      capMode !== (baselineUncapped ? 'uncapped' : 'capped') ||
      nextLimit !== baselineLimit ||
      nextReset !== baselineReset ||
      keyDisabled !== (apiKey.disabled ?? false));

  // Reset the form when the key under us changes, and follow server changes
  // in the fields the user has not touched — but never over edits in flight.
  // This is the render-phase adjustment pattern (cf. `useNowBucket`): the
  // previous record identity is state, so a new server record re-seeds the
  // untouched fields before commit instead of in an effect (which would
  // flash the stale field and trip set-state-in-effect), and the guard
  // makes the re-render it schedules a no-op.
  //
  // Full re-seed only for a different key (route hash change, incl. first
  // arrival). A merely-clean form must NOT re-seed: syncForm clears the
  // per-field touched flags, and a user who tapped the reset picker back to
  // its mapped baseline (e.g. Never over a server "yearly") is
  // clean-by-comparison yet has still made the choice the save diff has to
  // honour. Post-save re-seeding is explicit, in handleSave's onSuccess.
  const [prevApiKey, setPrevApiKey] = useState<ApiKey | null>(null);
  const [prevRouteHash, setPrevRouteHash] = useState<string | null>(null);
  if (apiKey && apiKey !== prevApiKey) {
    setPrevApiKey(apiKey);
    if (prevRouteHash !== hash) {
      setPrevRouteHash(hash);
      syncForm(apiKey);
    } else {
      if (!nameTouched) setName(apiKey.name ?? '');
      if (!capTouched) {
        const unc = !(apiKey.limit !== null && apiKey.limit !== undefined && apiKey.limit > 0);
        setCapMode(unc ? 'uncapped' : 'capped');
        setCapText(unc ? '' : decimalSeed(apiKey.limit as number));
      }
      if (!resetTouched) setReset(asResetChoice(apiKey.limit_reset));
      if (!disabledTouched) setKeyDisabled(apiKey.disabled === true);
    }
  }

  // Dirty guard (keys-models#15): while the form is dirty, intercept the
  // removal (header back, swipe back, hardware back) and confirm the discard
  // instead of silently losing cap edits. On Discard the stored action is
  // dispatched once through the allow flag; on Keep editing the sheet closes
  // and the user stays put. Subscribed only while dirty or saving, so a
  // clean, idle screen navigates normally and a settled save disarms it.
  // The pending arm matters even when the optimistic cache write has
  // already made the form read clean: without it the guard unsubscribed
  // mid-PATCH and the user could pop to the screen underneath, where the
  // success path would announce "Saved" over whatever is on top.
  useEffect(() => {
    if ((!dirty && !updateKey.isPending) || !navigation?.addListener) return;
    return navigation.addListener('beforeRemove', (event) => {
      if (discardAllowedRef.current) {
        discardAllowedRef.current = false;
        pendingRemoveActionRef.current = null;
        return;
      }
      event.preventDefault();
      // A save in flight is not discardable: popping now would land on the
      // screen underneath mid-PATCH, where the success path announces
      // "Saved" over whatever is on top. Hold the user here until it
      // settles; the controls are disabled meanwhile (below), so nothing
      // can change under the in-flight write either.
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
      // No stored action (the listener always stores one before opening this
      // sheet, so this is a defensive path only): never pop blindly — if the
      // user has already left, `router.back()` would pop whatever is on top.
      router.back();
    }
  }, [navigation]);

  const canSave = dirty && !capError && !nameError && !updateKey.isPending;

  /**
   * The hash the app can hand OpenRouter for *this* key.
   *
   * `apiKey.hash` first: it is the account's own identifier, and a record that
   * arrived from the per-hash route always carries it. The route param is the
   * fallback for a key matched out of the list by label (the list returns the
   * raw secret's hash only for keys created through the API), so a key reachable
   * from the keys tab still gets a link rather than a bare list. Empty means no
   * usable link, and the row is not rendered.
   */
  const keyHash = apiKey?.hash ?? (hashIsPlausible ? hash : null);

  const handleSave = useCallback(() => {
    const effectiveHash = apiKey?.hash ?? (hashIsPlausible ? hash || null : null);
    if (!apiKey || !effectiveHash || !canSave) return;
    const input: {
      name?: string;
      limit?: number | null;
      limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
      disabled?: boolean;
    } = {};
    if (nameTouched && name.trim() !== (apiKey.name ?? '').trim()) input.name = name.trim();
    // Per-field diffs against the just-read record (not a full-body rewrite):
    // a rename must never restate the cap, because restating `limit_reset`
    // through the selector would collapse a server cadence the picker cannot
    // express ("yearly" reads as Never) into `null` — silently stripping a
    // policy the user never touched. `limit_reset` is sent only when the
    // user actually changed the reset picker, and only when the mapped
    // value differs from the raw server cadence.
    if (capTouched && nextLimit !== baselineLimit) input.limit = nextLimit;
    if (resetTouched && RESET_TO_API[nextReset] !== (apiKey.limit_reset ?? null)) {
      input.limit_reset = RESET_TO_API[nextReset];
    }
    if (disabledTouched && keyDisabled !== (apiKey.disabled ?? false)) input.disabled = keyDisabled;
    updateKey.mutate(
      {
        hash: effectiveHash,
        input,
      },
      {
        onSuccess: (updated) => {
          if (updated) syncForm(updated as ApiKey);
          void haptics.success();
          say('Saved. OpenRouter applied the change to this key.');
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
  ]);

  /* ------------------------------------------------------------ delete -- */

  const connected = apiKey ? isConnectedKey(apiKey, profile) : false;
  const reportedReset = apiKey ? unlistedReset(apiKey.limit_reset) : null;

  /**
   * Close the delete sheet — unless the DELETE is in flight. While pending the
   * sheet is non-dismissible (scrim, X and hardware back all funnel here), and
   * the in-sheet Keep button goes through the same guard, so there is no path
   * that drops the sheet and then pops the stack from under the user when the
   * mutation lands (keys-models#5).
   */
  const handleCloseDelete = useCallback(() => {
    if (deleteKey.isPending) return;
    setConfirmingDelete(false);
  }, [deleteKey.isPending]);

  /**
   * Everything that must happen once the account no longer holds this key.
   *
   * Shared by the success path and the converged-404 path rather than
   * duplicated, because the two differ only in how the server worded it: in
   * both cases the key does not exist any more, and an app still authenticating
   * with it has to stop.
   */
  const afterDelete = useCallback(
    async (captured?: {
      epoch: number;
      label: string | null;
      tier: string | null;
      userId: string | null;
      hash: string;
    }) => {
      setConfirmingDelete(false);
      // Deleting the credential this app is holding removes the app's own
      // access. Say so by actually doing it, rather than leaving a stored key
      // that now 401s on the next request.
      //
      // The cache goes with it. `disconnect()` already drops every cached
      // response, but this is the belt to that suspenders: the previous
      // account's key list (names, hashes, spend caps) must not survive a
      // sign-out and be served intact to whoever connects next.
      const now = useCredentialStore.getState();
      const stillSameCredential =
        captured === undefined ||
        (now.epoch === captured.epoch &&
          (now.profile?.label ?? null) === captured.label &&
          (now.profile?.tier ?? null) === captured.tier &&
          (now.profile?.userId ?? null) === captured.userId);
      if (connected && stillSameCredential) {
        await disconnect();
        // Announce only after the disconnect settles: saying "signed out"
        // before awaiting it told the user the credential was gone even
        // when the keychain clear then failed and it was still stored.
        // Mirror Settings' onDisconnect: a disconnect that left a store
        // error (e.g. the copied key could not be cleared from the
        // clipboard) is announced here, before navigating back — the Keys
        // tab's disconnected branch does not surface it. Stay put only
        // when the credential is still stored (the keychain clear failed
        // and the app is still connected), exactly as Settings stays.
        const after = useCredentialStore.getState();
        if (after.status !== 'disconnected') {
          if (after.error) {
            say(after.error.message);
            void haptics.warning();
          }
          return;
        }
        say('Key deleted. You have been signed out.');
        void haptics.success();
        if (after.error) {
          say(after.error.message);
          void haptics.warning();
        }
        queryClient.clear();
      } else {
        say('Key deleted.');
        void haptics.success();
      }
      // The delete has landed; any unsaved edits die with the key, so the dirty
      // guard must not intercept this one removal.
      discardAllowedRef.current = true;
      // Pop only if this screen is still on top. The mutation can outlive the
      // sheet if the user backed out of it (the sheet now prevents that while
      // pending, but focus is still the authority — never pop whatever screen
      // the user has since navigated to).
      if (mountedRef.current && isFocusedRef.current) router.back();
    },
    [connected, disconnect, queryClient, say]
  );

  const handleConfirmDelete = useCallback(() => {
    const effectiveHash = apiKey?.hash ?? (hashIsPlausible ? hash || null : null);
    if (!apiKey || !effectiveHash || deleteKey.isPending) return;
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
      // `DELETE` of a key that is already gone answers 404 because the route
      // asserts `deleted === true`. That is the outcome the user asked for —
      // the reply to their first attempt can have been lost after the server
      // committed — so it takes the same path as success instead of leaving an
      // error on a sheet and a row on a list for a key that no longer exists.
      onError: (error) => {
        if (deleteIsConverged(error)) void afterDelete(captured);
      },
    });
  }, [apiKey, afterDelete, deleteKey, hash, hashIsPlausible]);

  /* ------------------------------------------------------------- render -- */

  // Settled retryable-checking: status still 'checking', no profile, the
  // probe error retained. `useCredentialPending` also reports this settled
  // checking+error shape as pending (its selector includes it), so this
  // raw-triple branch deliberately precedes the pending skeleton branch
  // below: the user gets a retry (and pull-to-refresh) instead of a
  // skeleton, instead of falling through to the Management gate forever —
  // no retry, no pull-to-refresh, indefinitely offline at first launch.
  // Mirror the Keys tab's gate on the raw triple instead.
  if (credentialStatus === 'checking' && profile === null && credentialError) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={() => void retryCredential()}
        refreshing={credentialBusy}
        refreshTitle={undefined}
      >
        <KeyDetailLiveRegion message={liveMessage} />
        <ErrorState
          error={credentialError}
          onRetry={() => void retryCredential()}
          busy={credentialBusy}
        />
      </Screen>
    );
  }
  if (credentialPending) {
    return (
      <Screen testID="key-detail-screen">
        <KeyDetailLiveRegion message={liveMessage} />
        <KeyDetailSkeleton />
      </Screen>
    );
  }
  if (credentialStatus === 'invalid' || credentialStatus === 'disconnected') {
    return (
      <Screen testID="key-detail-screen">
        <KeyDetailLiveRegion message={liveMessage} />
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
        <KeyDetailLiveRegion message={liveMessage} />
        <ManagementGate capability="keys.manage" />
      </Screen>
    );
  }

  /**
   * What this screen may claim about the key, in order of authority:
   *
   *   1. the per-hash route answered `404` — the only evidence that the key is
   *      genuinely gone;
   *   2. it failed some other way, which is a failure to look, not a verdict;
   *   3. either read is still in flight — a skeleton, never an answer;
   *   4. the list failed and the per-hash read has not been able to run;
   *   5. nothing is outstanding and the key is in neither answer.
   *
   * The bug this replaces: the screen resolved the record out of the list cache
   * alone and said "Key not found" whenever the lookup missed — including for a
   * key sitting on page two of an account with more than one page.
   */
  const detailNotFound = detail.error?.kind === 'not_found';
  const detailFailed = detail.isError && !detailNotFound;
  const listLoading = query.isPending && query.fetchStatus !== 'idle';
  const detailLoading = detail.isPending && detail.fetchStatus !== 'idle';

  if (
    !apiKey &&
    (listLoading || detailLoading) &&
    (query.fetchStatus === 'paused' || detail.fetchStatus === 'paused' || !online)
  ) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || query.isFetching || detail.isFetching}
        refreshTitle={undefined}
      >
        <KeyDetailLiveRegion message={liveMessage} />
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={handleRefresh}
          busy={refreshBusy}
        />
      </Screen>
    );
  }

  if (!apiKey && (detailLoading || listLoading)) {
    return (
      <Screen testID="key-detail-screen">
        <KeyDetailLiveRegion message={liveMessage} />
        <KeyDetailSkeleton />
      </Screen>
    );
  }

  if (!apiKey && detailNotFound && listSettled) {
    return (
      <Screen testID="key-detail-screen">
        <KeyDetailLiveRegion message={liveMessage} />
        <EmptyState
          title="Key not found"
          body="OpenRouter answered that this key is not on the account. It was deleted, possibly from another device — or it belongs to a different OpenRouter account than the one this app is connected to."
          action={<Button label="Back to keys" variant="secondary" onPress={handleBackToKeys} />}
        />
      </Screen>
    );
  }

  if (!apiKey && detailFailed) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || query.isFetching || detail.isFetching}
        refreshTitle={undefined}
      >
        <KeyDetailLiveRegion message={liveMessage} />
        <ErrorState error={detail.error as ApiError} onRetry={handleRefresh} busy={refreshBusy} />
      </Screen>
    );
  }

  if (!apiKey && query.isError) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || query.isFetching || detail.isFetching}
        refreshTitle={undefined}
      >
        <KeyDetailLiveRegion message={liveMessage} />
        <ErrorState error={query.error as ApiError} onRetry={handleRefresh} busy={refreshBusy} />
      </Screen>
    );
  }

  // An implausible route hash is a verdict about the parameter, not the
  // account: no fetch was fired for it (above), and once the list has
  // settled without containing it there is nothing legitimate left to
  // resolve — say so plainly instead of implying a lookup happened. A
  // list-matched record never reaches here (`apiKey` would be set).
  if (!apiKey && hash && !hashIsPlausible && listSettled) {
    return (
      <Screen testID="key-detail-screen">
        <KeyDetailLiveRegion message={liveMessage} />
        <EmptyState
          title="Key not found"
          body="This link does not carry a recognisable key identifier, so nothing was looked up. Open the key from the Keys tab."
          action={<Button label="Back to keys" variant="secondary" onPress={handleBackToKeys} />}
        />
      </Screen>
    );
  }

  if (!apiKey) {
    return (
      <Screen testID="key-detail-screen">
        <KeyDetailLiveRegion message={liveMessage} />
        <EmptyState
          title="Key not found"
          body="This screen has no hash to look up, so there is nothing to show. Open the key from the Keys tab."
          action={<Button label="Back to keys" variant="secondary" onPress={handleBackToKeys} />}
        />
      </Screen>
    );
  }

  // Every displayed figure comes from the pure summary — no client-side cost
  // arithmetic. `limitUsed` is the windowed fraction the meter renders, and
  // `capMeterCaption` (shared with the Keys tab) pairs the summary's windowed
  // spend with the cap so caption and meter agree. Lifetime spend is the
  // labelled "Total — since the key was created" row below.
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

  // Read-only expiry (keys-models#14): the PATCH route rejects expiry edits,
  // so this is a fact with a tone, never a control. Warning only when the
  // expiry is past or inside 30 days — a permanent-looking key must not read
  // identical to one about to die.
  const expiry = expiryState(apiKey.expires_at);

  // BYOK windows, shown only for a key that actually spends through BYOK —
  // a wall of $0.00 BYOK rows on every other key reconciles nothing.
  const byokWindows = [
    { title: 'BYOK total', subtitle: 'Since the key was created', value: apiKey.byok_usage },
    { title: 'BYOK today', subtitle: 'Current UTC day', value: apiKey.byok_usage_daily },
    { title: 'BYOK this week', subtitle: 'Current UTC week', value: apiKey.byok_usage_weekly },
    { title: 'BYOK this month', subtitle: 'Current UTC month', value: apiKey.byok_usage_monthly },
  ].filter((row) => (row.value ?? 0) > 0);

  // The delete sheet's usage sentence, built as four explicit complete
  // strings (reported/unreported × parseable/unparseable creation date,
  // the date formatted once): fragment assembly lost the period in one
  // combination and capitalisation in another, in the last text before an
  // irreversible delete.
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
      refreshTitle={
        (listed !== null ? query.dataUpdatedAt : detail.dataUpdatedAt) > 0
          ? formatLastUpdated(listed !== null ? query.dataUpdatedAt : detail.dataUpdatedAt)
          : undefined
      }
    >
      <KeyDetailLiveRegion message={liveMessage} />
      <Stack.Screen options={{ title: displayName(apiKey) }} />

      {/* ------------------------------------------------------ status strip */}
      <View style={{ gap: theme.spacing.sm }}>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.sm }}>
          {/* Disabled and expiry are independent facts: a disabled key that
              has also expired carries both chips, and neither state ever
              reads as the green "Active" an expired-but-enabled key used to
              wear at the top of the screen. */}
          {isDisabledKey ? <Chip label="Disabled" tone="danger" /> : null}
          {expiry === 'expired' ? (
            <Chip label="Expired" tone="danger" />
          ) : expiry === 'soon' ? (
            <Chip label="Expiring soon" tone="warning" />
          ) : null}
          {!isDisabledKey && expiry !== 'expired' && expiry !== 'soon' ? (
            <Chip label="Active" tone="success" />
          ) : null}
          {/* No "No spend cap" chip: the meter below already states it
              ("No spend cap" over the spent figure), and two identical
              statements side by side read as a glitch, not emphasis. */}
          {uncapped ? null : <Chip label={`${formatMoney(apiKey.limit)} cap`} tone="neutral" />}
          {apiKey.is_management_key === true ? <Chip label="Management" tone="management" /> : null}
        </View>

        <Text variant="caption" tone="tertiary" tabular numberOfLines={1}>
          {apiKey.label ?? 'No label returned'}
        </Text>

        <View style={{ gap: theme.spacing.xs }}>
          <ProgressMeter
            value={used}
            tone={consumptionTone(used)}
            caption={uncapped ? undefined : capMeterCaption(keySummary)}
            accessibilityLabel={uncapped ? 'No spend cap' : undefined}
            height={8}
            noLimit={uncapped}
          />
          <Text variant="caption" tone="tertiary" tabular>
            {uncapped
              ? apiKey.usage === null || apiKey.usage === undefined
                ? 'Spend unreported'
                : `${formatMoney(apiKey.usage)} spent`
              : apiKey.limit_remaining !== null && apiKey.limit_remaining !== undefined
                ? `${formatMoney(apiKey.limit_remaining)} remaining`
                : used === null
                  ? 'Spend unreported'
                  : `${formatPercent(used)} of the cap used`}
          </Text>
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

      {/* At most one notice (keys-models#4): connected outranks uncapped
          outranks disabled; the losers are carried by their chips above, so
          alarm colour is spent once, on the fact that matters most. */}
      {connected ? (
        <Notice
          tone="info"
          title="This is the key this app is connected with"
          body="Deleting it signs the app out. Every screen that needs a Management key stops loading until a new key is entered."
        />
      ) : uncapped ? (
        <Notice
          tone="warning"
          title="This key has no spend cap"
          // The serving claim is conditional: a disabled or expired key
          // serves nothing (its chip says so), and the warning must not
          // assert the opposite of the state beside it.
          body={
            isDisabledKey || expiry === 'expired'
              ? 'If this key is enabled and unexpired, OpenRouter will keep serving requests for it until the account balance runs out. An uncapped key has the largest blast radius on the account — set a cap and a reset period below if this key is not otherwise bounded.'
              : 'OpenRouter will keep serving requests for it until the account balance runs out. An uncapped key has the largest blast radius on the account — set a cap and a reset period below if this key is not otherwise bounded.'
          }
        />
      ) : isDisabledKey ? (
        <Notice
          tone="warning"
          title="This key is disabled"
          body="Every request made with it is rejected before it reaches a provider. Re-enabling it restores access immediately, with no other change. OpenRouter records this state as “disabled” on the key."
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
              // Reserved slot at the same height: without it the header
              // grows a line when "Unsaved changes" appears and every field
              // below jumps. Hidden from assistive tech while empty.
              <Text
                variant="captionStrong"
                testID="unsaved-changes-placeholder"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={{ minHeight: theme.type.captionStrong.lineHeight }}
              >
                {''}
              </Text>
            )
          }
        />

        <TextField
          label="Name"
          autoCapitalize="words"
          value={name}
          onChangeText={(text) => {
            setName(text);
            setNameTouched(true);
          }}
          placeholder="Name"
          error={nameTouched || dirty ? nameError : null}
          disabled={updateKey.isPending}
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
              if (next === 'uncapped') say('Warning: This key can spend the entire balance');
            }}
            accessibilityLabel="Spend cap"
            disabled={updateKey.isPending}
          />
          {/* The inline warning repeats the top uncapped notice only when
              that notice is not already on screen: shown when the user
              chose No limit this session (`capTouched`), or when the
              connected notice outranks the uncapped one. A seeded-uncapped
              key otherwise reads the same alarm twice, contradicting the
              one-notice hierarchy above. Treatment matches the create
              screen's: warning icon + secondary text in one accessible
              group. */}
          {capMode === 'uncapped' && (capTouched || connected) ? (
            <View
              style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm }}
              accessible
              accessibilityLabel="Warning: This key can spend the entire balance"
            >
              <Icon name="warning" size={16} color={theme.colors.warning} />
              <Text variant="caption" tone="secondary" style={{ flexShrink: 1 }}>
                This key can spend the entire balance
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
            value={capText}
            onChangeText={(text) => {
              setCapText(text);
              setCapTouched(true);
            }}
            placeholder="e.g. 25"
            keyboardType="decimal-pad"
            error={capError}
            disabled={updateKey.isPending}
            // An unlisted server cadence reads as "Never" in the picker, and
            // the generic never-caption ("does not refill automatically")
            // would then assert a policy the server never set. While the
            // picker still reads Never over a reported cadence, the hint
            // carries the cadence verbatim instead (touched or not).
            hint={`OpenRouter rejects requests once the cap is reached. ${
              reportedReset && reset === 'never'
                ? `OpenRouter reports this cap as resetting ${reportedReset}.`
                : resetCaption(reset)
            }`}
            footer={
              // Always rendered at caption height (empty when unparseable):
              // the echo line appearing/disappearing shifted the fields
              // below it, and the exact (non-compact) figure is the one the
              // reader compares digit by digit against what they typed.
              <Text
                variant="caption"
                tone="tertiary"
                style={{ minHeight: theme.type.caption.lineHeight }}
              >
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
              }}
              accessibilityLabel="Cap reset period"
              disabled={updateKey.isPending}
            />
            {/* Suppressed while the hint above carries the verbatim
                cadence, so the two statements cannot contradict. */}
            {reportedReset && reset === 'never' ? null : (
              <Text variant="caption" tone="tertiary">
                {resetCaption(reset)}
              </Text>
            )}
            {reportedReset && resetTouched && reset === 'never' ? (
              // The server reports a cadence the picker cannot express. Say so
              // rather than letting the selector's "Never" stand in for it.
              <Text variant="caption" tone="warning">
                {`OpenRouter reports this cap as resetting ${reportedReset}. The options above cannot express that, so saving will set it to no reset period.`}
              </Text>
            ) : null}
          </View>
        ) : null}

        <View style={{ borderRadius: theme.radius.md, overflow: 'hidden' }}>
          <ToggleRow
            label="Disabled"
            detail="Rejects every request made with this key, without deleting it. Reversible."
            value={keyDisabled}
            onToggle={(v) => {
              setKeyDisabled(v);
              setDisabledTouched(true);
            }}
            tone="danger"
            inset
            disabled={updateKey.isPending}
          />
        </View>

        {saveError ? <ErrorState error={saveError} compact /> : null}

        <View ref={discardInvokerRef}>
          <Button
            label="Save changes"
            block
            onPress={handleSave}
            disabled={!canSave}
            loading={updateKey.isPending}
            accessibilityHint={
              !dirty
                ? 'No changes to save'
                : nameError
                  ? 'Enter a name to save'
                  : capError
                    ? 'Fix the cap amount to save'
                    : 'Applies the name, spend cap, reset period and disabled state to this key'
            }
          />
        </View>

        {/* Always rendered at caption height (empty and AT-hidden while
            unset) so the confirmation appearing after a save does not push
            the facts sections below it down the screen. */}
        <Text
          variant="caption"
          tone="success"
          center
          testID="saved-confirmation"
          accessibilityElementsHidden={!savedAt}
          importantForAccessibility={savedAt ? undefined : 'no-hide-descendants'}
          style={{ minHeight: theme.type.caption.lineHeight }}
        >
          {savedAt ? 'Saved. OpenRouter applied the change to this key.' : ''}
        </Text>
      </Section>

      {/* ------------------------------------------------------------ facts */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Usage by window" />
        <RowGroup>
          <ListRow
            title="Total"
            subtitle="Since the key was created"
            value={formatMoney(apiKey.usage)}
          />
          <ListRow
            title="Today"
            subtitle="Current UTC day"
            value={formatMoney(apiKey.usage_daily)}
          />
          <ListRow
            title="This week"
            subtitle="Current UTC week"
            value={formatMoney(apiKey.usage_weekly)}
          />
          <ListRow
            title="This month"
            subtitle="Current UTC month"
            value={formatMoney(apiKey.usage_monthly)}
          />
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

      {/* Facts only — nothing here restates the editable form above. Name,
          status and label used to be duplicated here in read-only form
          (keys-models#4); the strip carries the label, the chips carry the
          status, and the form carries the name. */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Key" />
        <RowGroup>
          <ListRow title="Type" value={keyTypeLabel(apiKey)} />
          <ListRow
            title="Expiry"
            value={apiKey.expires_at ? formatTimestamp(apiKey.expires_at) : 'No expiry'}
            valueTone={expiry === 'expired' || expiry === 'soon' ? 'warning' : 'secondary'}
            detail={
              expiry === 'expired' ? 'Expired' : expiry === 'soon' ? 'Expiring soon' : undefined
            }
          />
          {uncapped ? null : (
            <ListRow
              title="Include BYOK spend in this cap"
              subtitle="Whether BYOK spend counts toward this cap"
              value={onOff(apiKey.include_byok_in_limit)}
              valueTone={
                apiKey.include_byok_in_limit === null || apiKey.include_byok_in_limit === undefined
                  ? 'tertiary'
                  : 'secondary'
              }
            />
          )}
          <ListRow title="Created" value={formatTimestamp(apiKey.created_at)} />
          <ListRow title="Last updated" value={formatTimestamp(apiKey.updated_at)} />
          {/* §7.2 (Keys) and §4.2 (sign out): the app cannot revoke a key, so
              the one link it owes the user is the key's own page — not the
              list, which for an account with a page of keys is a hunt. */}
          {keyHash ? (
            <ListRow
              external
              title="Open this key on openrouter.ai"
              subtitle="Revoke it, or see it in the account's key list"
              navigates
              onPress={() =>
                void openExternalOrSay(openRouterKeyUrl(keyHash), say, openRouterKeyUrl(keyHash))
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
        {/* One surface at a time: while the sheet is open it covers this, so
            the same failure is rendered inside the sheet instead. */}
        {deleteError && !confirmingDelete ? <ErrorState error={deleteError} compact /> : null}
        <View ref={deleteInvokerRef}>
          <Button
            label={`Delete ${displayName(apiKey)}`}
            variant="destructive"
            block
            leading={<Icon name="delete" size={16} />}
            onPress={() => {
              // A failure from the last attempt is not evidence about this one.
              deleteKey.reset();
              setDeleteAcknowledged(false);
              setConfirmingDelete(true);
            }}
            accessibilityHint="Opens a confirmation before permanently deleting this key"
          />
        </View>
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
        dismissible={!deleteKey.isPending}
        returnFocus={{ ref: deleteInvokerRef, label: `Delete ${displayName(apiKey)}` }}
        title={`Delete ${displayName(apiKey)}?`}
        subtitle="This cannot be undone"
      >
        <Notice
          tone="danger"
          title="Every client using this key will start failing"
          body="The key is invalid the moment OpenRouter accepts the deletion. Any app, script, CI job or server still holding it gets 401 Unauthorized on its next request and must be given a new key."
        />
        {connected ? (
          <>
            <Notice
              tone="danger"
              title="This is the key this app is connected with"
              body="Deleting it signs this app out immediately. Screens that need a Management key will stop loading until you connect a new one."
            />
            {/* Scaled friction for the sign-out case (keys-models#6): the
                acknowledgement must be switched on before Delete enables. */}
            <View style={{ borderRadius: theme.radius.md, overflow: 'hidden' }}>
              <ToggleRow
                label="I understand deleting this key signs the app out"
                value={deleteAcknowledged}
                onToggle={setDeleteAcknowledged}
                tone="danger"
                inset
              />
            </View>
          </>
        ) : null}
        <Text variant="caption" tone="secondary">
          {deleteUsageCopy}
        </Text>
        {/* The failure has to be readable *while the sheet is open* — a message
            rendered behind the modal was invisible, so a failed delete looked
            like a button that did nothing. */}
        {deleteError ? <ErrorState error={deleteError} compact /> : null}
        {/* Stacked, safe action first and full-width (keys-models#6): the
            destructive confirm reads stronger than the way out — solid danger
            fill against the neutral Keep — instead of two equal buttons where
            the filled one was the safe choice. Keep is disabled (and the sheet
            non-dismissible) while the DELETE is in flight. */}
        <View style={{ gap: theme.spacing.sm }}>
          <Button
            label="Keep the key"
            variant="secondary"
            block
            disabled={deleteKey.isPending}
            onPress={handleCloseDelete}
          />
          <Button
            label="Delete permanently"
            variant="destructive"
            filledDanger
            block
            disabled={connected && !deleteAcknowledged}
            onPress={handleConfirmDelete}
            loading={deleteKey.isPending}
            accessibilityHint={
              connected && !deleteAcknowledged
                ? 'Turn on the switch above to enable deletion. Permanently deletes this key and signs you out.'
                : 'Permanently deletes this key. This cannot be undone.'
            }
          />
        </View>
      </Sheet>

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
