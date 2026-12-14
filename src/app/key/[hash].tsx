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
import { InteractionManager, View, type TextStyle } from 'react-native';

import { Icon } from '../../components/ui/Icon';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ManagementGate } from '../../components/ManagementGate';
import {
  CAP_MODE_OPTIONS,
  NAME_HINT,
  NAME_PLACEHOLDER,
  capMeterCaption,
  decimalSeed,
  displayName,
  isKeyCapped,
  asResetChoice,
  RESET_OPTIONS,
  RESET_TO_API,
  resetCaption,
} from '../../components/keys/keyForm';
// The one shared key-name submit cap (code points, unpaired-surrogate
// dropping) — the same helper the Keys tab submits with, so a rename here
// and a create there cap identically.
import { capKeyNameForSubmit, KEY_NAME_MAX_LENGTH } from '../(tabs)/keys';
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
 * and it is treated as such: if the labels are equal we say the key only
 * *looks like* the connected one, because two keys on one account can share a
 * redacted label. Every user-facing claim derived from this match is hedged
 * accordingly, and the delete path does not act on the label alone: after the
 * DELETE lands it probes the stored credential (`GET /key`) — still valid
 * means a same-label different key was deleted and the app stays connected;
 * unauthorized means this really was the connected key and only then does the
 * app disconnect. (`GET /key` reports no hash, so no exact-hash test exists.)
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
  // Tri-state like `onOff` below: the schema admits this flag as
  // `softBool.nullish()`, so an absent/unreported value must not be read as
  // "Inference key" — that is a type the server never reported.
  if (key.is_management_key === true) return 'Management key';
  if (key.is_management_key === false) return 'Inference key';
  return 'Not reported';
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
 * Upper bound on the post-delete credential probe (`GET /key`) wait. The
 * shared client already allows 20s per attempt ×3 with backoff; left
 * unbounded the probe could hold the delete sheet non-dismissible for over a
 * minute. Aborting at this bound reads as inconclusive (see `afterDelete`),
 * which safely stays connected for the next foreground verify to settle.
 */
const DELETE_PROBE_TIMEOUT_MS = 10_000;

/**
 * Bounded wait for the push transition to drain before the below-the-fold
 * sections (usage windows, key facts, danger zone) mount — the generation
 * detail's heavy-reveal race (`HEAVY_REVEAL_TIMEOUT_MS` there), without the
 * `transitionEnd` leg: this screen traditionally reads `useNavigation` only
 * for the dirty guard, and `InteractionManager` already waits for the
 * transition's interactions to drain on its own.
 */
const BELOW_FOLD_REVEAL_TIMEOUT_MS = 1000;

/**
 * Mount latch for the below-the-fold sections. The status strip and edit
 * form mount in the first commit; everything from Usage by window down
 * (~90 native views) waits until interactions drain, so the push transition
 * never competes with their mount commit on a $150 Android. The timeout
 * bounds the wait when interactions never drain (continuous scrolling):
 * the sections pop in below the fold rather than never appearing. A plain
 * rAF would fire next frame — still inside the transition — which is why
 * this is `runAfterInteractions`, mirroring `useTabWarm`'s delivery.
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
 * Visually-hidden but assistive-tech-visible style for the sr-only heading
 * naming this key in the status strip below (the native Stack title is not
 * a heading-rotor stop). Announcements do not use a local live region any
 * more: they ride the shared `announce()` singleton (see `say` below).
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
  // Scaled like the real caption/overline text they stand in for, so the
  // skeleton does not grow a line when the real text lands at large
  // Dynamic Type (#0).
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
 * The settled checking+error gate (checking, no profile, probe error
 * retained), owning the volatile credential subscriptions: the `error`
 * object identity (minted fresh per failed probe) and the `isRevalidating`
 * flip on every foreground verify. The screen root reads only the boolean
 * form (`error !== null`, plus status/profile), so a settled detail commits
 * zero times per foreground probe; when the gate fires, only this child
 * re-renders (Keys tab `CheckingErrorScreen` precedent). The probe-retry
 * latch lives here with the branch it serves: the store's `isRevalidating`
 * covers probes against an *already connected* credential, so a first-check
 * retry needs its own busy state for up to its full probe.
 */
function KeyDetailCheckingError() {
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const retryInFlightRef = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (retryInFlightRef.current) return;
    // The server-named Retry-After wait gates this retry too (Keys tab
    // precedent): re-probing `GET /key` inside the named window earns a fresh
    // full deadline. The ErrorState button enforces the wait on its own; the
    // pull-to-refresh lands here directly and would bypass it.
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

  // The parent gate read the boolean form; if the error cleared between that
  // render and this one, fall back to the pending skeleton rather than an
  // errorless ErrorState.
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
 * The no-record-yet pending branch, owning the `useIsOnline` subscription:
 * online flips re-render only this branch, never the settled screen root.
 * Online is consulted here (and only here) because its sole consumer is
 * branch selection — the paused-offline first load below versus the bare
 * skeleton — so the two pending shapes live in one child that decides.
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
  // Online skeleton: pull-to-refresh must acknowledge the gesture even
  // while the first load is still in flight (a hung-but-'online' network
  // otherwise pulses this skeleton for up to a minute with a dead pull).
  // `onRefresh` is the shared latch/Retry-After-guarded handler, and its
  // refetch settles the manual latch via `settleOrPaused`, so repeat pulls
  // coalesce instead of restarting the fetch.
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
  // Scaled reserves for the caption-height slots below (cap echo, saved
  // confirmation, unsaved-changes placeholder): RN scales the real text's
  // line box with fontScale but never a dp style value, so a raw
  // `lineHeight` reserve collapses a line at large Dynamic Type (#0).
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const captionStrongHeight = useScaledLineHeight(theme.type.captionStrong.lineHeight);
  const tier = useCredentialTier();
  const canManage = useCan('keys.manage');
  const profile = useCredentialStore((s) => s.profile);
  const disconnect = useCredentialStore((s) => s.disconnect);
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  // Boolean form only: the error *object* is minted fresh per failed probe
  // and `isRevalidating` flips per foreground verify — subscribing either at
  // this root re-rendered the settled screen twice per foreground. The
  // checking+error branch (`KeyDetailCheckingError`) owns those subscriptions.
  const credentialHasError = useCredentialStore((s) => s.error !== null);
  const credentialEpoch = useCredentialEpoch();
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

  // Announcements ride the shared `announce()` singleton alone (keys.tsx
  // precedent): native speaks via `AccessibilityInfo`, web via the singleton
  // aria-live region — identical repeats re-announce there via its
  // alternated suffix. A screen-local live region would double-speak every
  // message on web and waste a root re-render on native for a node that
  // renders null there.
  const say = useCallback((msg: string) => {
    announce(msg);
  }, []);
  // When a warning last spoke, stamped at the warning sites (selecting
  // "No limit", disabling the connected key) immediately before they call
  // `say`. The clean→dirty announcement below yields to a warning from the
  // same interaction: two announcements in one commit would clobber each
  // other — on web the second overwrites the singleton region's text, on
  // native the second replaces the first in the queue.
  const lastSayAtRef = useRef(0);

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
  // closes back into the form ("Keep editing"). `Button` forwardRefs its
  // host Pressable, so the refs go on the Buttons directly (keys.tsx
  // precedent): a ref on a wrapper View resolved to a plain non-accessible
  // node, and `Sheet`'s restore was a no-op on iOS (setAccessibilityFocus on
  // a non-accessible View) and on web (focus() on a non-focusable div).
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
  // The exact predicate handed to `useApiKey` below, named once: the render
  // branches also read it (the idle-enabled skeleton guard), and the two
  // copies must never drift apart.
  const detailEnabled = canManage && listed === null && !query.isPending && hashIsPlausible;
  // The raw route param must never enter the per-hash query key either: the
  // hook builds its key from whatever hash it is handed, and TanStack hashes
  // that key (JSON.stringify) on every render — a multi-megabyte deep-link
  // hash would cost a megabyte stringify per render on a low-end phone and
  // retain the string as a cache key, the exact cost the plausibility gate
  // above claims to eliminate. Implausible hashes pass `''` (the unit key a
  // disabled query never fetches under); the hook's own query-key derivation
  // is hardened the same way in `hooks/queries.ts` (see spillover).
  const detail = useApiKey(hashIsPlausible ? hash : '', tier, detailEnabled);
  const detailNotFoundEarly = detail.error?.kind === 'not_found';
  // The list has *settled* when it holds data OR has errored. The early-404
  // ghost guard must use this same test the render branches use: keying it
  // on `data !== undefined` alone left a hole where the list failed with no
  // cached data, the per-hash 404 was ignored, and the retained record
  // rendered as a live, editable form for a key that no longer exists.
  const listSettled = query.data !== undefined || query.isError;
  const apiKey = listed ?? (detailNotFoundEarly && listSettled ? null : (detail.data ?? null));
  // Memoized header options (Members precedent): the title derives from the
  // server record, which does not change while the user types, so keying the
  // memo on the derived title string keeps the options object identical
  // across Name/Cap keystrokes instead of dispatching `setOptions` (and a
  // native header update) to expo-router on every render.
  const screenTitle = apiKey ? displayName(apiKey) : '';
  const screenOptions = useMemo(() => ({ title: screenTitle }), [screenTitle]);
  // Render-phase list-observer switch (see `listObserverEnabled` above):
  // off once the per-hash read is the authority, back on if the held list
  // turns out to contain this key after all.
  if (listed === null && detail.data !== undefined && listObserverEnabled) {
    setListObserverEnabled(false);
  } else if (listed !== null && !listObserverEnabled) {
    setListObserverEnabled(true);
  }
  const queryClient = useQueryClient();
  // No root `useIsOnline`: online is only consulted by the no-record pending
  // branch (`KeyDetailPendingBranch` owns that subscription), so an online
  // flip never re-renders the settled detail.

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
  const [savedMessage, setSavedMessage] = useState(
    'Saved. OpenRouter applied the change to this key.'
  );
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteAcknowledged, setDeleteAcknowledged] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // The post-delete credential probe is in flight (see `afterDelete`): the
  // sheet stays open and non-dismissible, and every edit/delete control is
  // disabled, until the verdict lands — the key is already gone server-side,
  // so a live form would PATCH/DELETE a ghost.
  const [deleteProbePending, setDeleteProbePending] = useState(false);
  // Below-the-fold sections mount only once the push transition has drained
  // (see `useBelowFoldReady`); the strip/form above them mount immediately.
  const belowFoldReady = useBelowFoldReady();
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
    // Authority first, Retry-After second — and per task, not blanket. The
    // server-named wait gates every pull path that lands here (Keys tab
    // precedent): re-firing a read inside its named window earns a fresh 429
    // with a new full deadline. But the gate must scope to the reads this
    // refresh will actually fire: the held list when it contains this key,
    // the per-hash read alone once it has answered for a beyond-page key,
    // both only while neither has answered. The previous blanket gate let a
    // non-authoritative list 429 (retained error, no data, screen long since
    // switched to the per-hash record) deaden the pull — and, mirrored, left
    // the detail error's enabled Try again button silently no-op'ing behind
    // the list's wait. Skipping a gated task instead of refusing the whole
    // refresh keeps the authoritative retry alive; only when every authority
    // task is gated does the handler no-op (the ErrorState button then also
    // enforces its own wait, so nothing looks enabled-but-dead).
    const inRetryAfterWait = (error: unknown) =>
      Boolean(error) && retryAfterRemainingMs(toApiError(error)) > 0;
    const tasks: Promise<unknown>[] = [];
    if (listed !== null) {
      if (!inRetryAfterWait(query.error)) tasks.push(query.refetch());
    } else if (detail.data !== undefined) {
      if (!inRetryAfterWait(detail.error)) tasks.push(detail.refetch());
    } else {
      // `refetch()` ignores `enabled:false`, so both tasks here are gated on
      // the same predicates as their hooks: the list refetch only under a
      // resolved Management credential (a pull during the credential-pending
      // skeleton must acknowledge the gesture without firing a credentialless
      // request), and the per-hash task only on the plausibility/management
      // predicate — an implausible route hash (dots, slashes, controls,
      // multi-MB params) must never reach a Management-credential request on
      // retry/pull-to-refresh either. (Defense in depth for the hook's own
      // `queryFn` belongs in `hooks/queries.ts`; see spillover.)
      if (canManage && !inRetryAfterWait(query.error)) tasks.push(query.refetch());
      if (hashIsPlausible && canManage && !inRetryAfterWait(detail.error)) {
        tasks.push(detail.refetch());
      }
    }
    // Even with zero runnable tasks (every authority read inside its
    // Retry-After wait, or no Management credential resolved yet for the
    // credential-pending skeleton pull) the latch still flips through
    // `settleOrPaused`: the pull itself acknowledges — the RefreshControl
    // engages and settles — instead of landing as a dead gesture, while no
    // request is fired.
    setManualRefreshing(true);
    void settleOrPaused(queryClient, tasks).finally(() => setManualRefreshing(false));
  }, [manualRefreshing, listed, query, detail, queryClient, hashIsPlausible, canManage]);

  // Busy for the error branches' retry buttons: the latch or any live
  // fetch. A fetch paused offline is NOT busy — `settleOrPaused` resolves
  // the latch instantly against a dead network, and painting a spinner
  // for it misreads as "working"; the error branches pass `paused=`
  // separately instead, which disables the button without the spinner.
  const refreshBusy = manualRefreshing || query.isFetching || detail.isFetching;
  // The latest Retry-After deadline behind the *authority* read, for the
  // Screens' `refreshDisabledUntil`: inside the wait the pull control and
  // the web Refresh pill render disabled instead of offering a refresh the
  // handler above would refuse. Scoped exactly like `handleRefresh` (list
  // when it holds the key, per-hash once it has answered, both only while
  // neither has): the previous max-over-both let a dead list wait disable
  // the pull for an hour against a live per-hash record.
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
  // Dirty-guard bookkeeping: the removal action we prevented, and the
  // allow-once flag that lets the confirmed dispatch through the same listener.
  const pendingRemoveActionRef = useRef<unknown>(null);
  const discardAllowedRef = useRef(false);
  // Single-flight latch for `afterDelete`: a converged re-delete must not
  // start a second probe/disconnect racing the first.
  const afterDeleteInFlightRef = useRef(false);

  // Credential-swap reset (Keys tab `prevEpochRef` precedent, render-phase
  // form): the delete/discard sheets, the acknowledgement and the pending
  // removal action are unscoped component state, so a credential swap while
  // a sheet is open — the foreground verify rejects the stored key, the user
  // reconnects with a different one — would otherwise resurrect the sheet
  // unprompted on the reconnected record, acknowledgement pre-ticked from
  // the previous session, and a Discard press would dispatch a navigation
  // action captured before the disconnect. Render-phase adjustment (the
  // `prevApiKey` pattern below) so the resurrected sheet never paints for a
  // frame. The mutation *errors* live in React Query's observer, whose
  // `reset()` notifies subscribers synchronously — calling it mid-render
  // would update this component from its own render — so those reset in the
  // effect below instead; behind the now-closed sheets they cannot flash.
  // Previous-record tracking for the form sync below is declared here, above
  // the epoch block, because the block nils both (see below) — a declaration
  // further down would still be in its temporal dead zone when the block's
  // render-phase setters run on an epoch-change render.
  const [prevApiKey, setPrevApiKey] = useState<ApiKey | null>(null);
  const [prevRouteHash, setPrevRouteHash] = useState<string | null>(null);
  const [prevCredentialEpoch, setPrevCredentialEpoch] = useState(credentialEpoch);
  if (prevCredentialEpoch !== credentialEpoch) {
    setPrevCredentialEpoch(credentialEpoch);
    setConfirmingDelete(false);
    setConfirmingDiscard(false);
    setDeleteAcknowledged(false);
    // A "Saved" banner from the previous session must not paint on the
    // reconnected record inside its 2.6s window.
    setSavedAt(null);
    // The edit form itself resets with the credential (Keys tab search /
    // Models search precedent): pre-disconnect edits — a typed name, a cap —
    // must not resurrect live and unsaved against the reconnected record.
    // These resets stay unconditional (never behind the mutation-pending
    // skip in the effect below), and nil-ing the previous-record trackers
    // forces the next record down the full-seed path in the sync below.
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
  // Per-mutation reset latches, split from the epoch latch above: advancing
  // one epoch latch unconditionally (the previous shape) meant a mutation
  // still pending at swap time skipped its `reset()` — and because the latch
  // had already advanced, the settle-time effect re-run early-returned and
  // the reset never happened, so a stale save/delete error from the previous
  // account rendered on the reconnected session. Each mutation's latch
  // advances only when its own reset actually runs; settling re-runs this
  // effect (new result identity) and performs the deferred reset.
  const mutationEpochRef = useRef(credentialEpoch);
  const deleteResetEpochRef = useRef(credentialEpoch);
  const updateResetEpochRef = useRef(credentialEpoch);
  useEffect(() => {
    if (mutationEpochRef.current !== credentialEpoch) {
      mutationEpochRef.current = credentialEpoch;
      // The dirty-guard refs clear here rather than in the render-phase block
      // above (refs are not render values): they are only read by the
      // beforeRemove listener and the discard handler, neither of which can
      // run between this commit and its effects.
      pendingRemoveActionRef.current = null;
      discardAllowedRef.current = false;
    }
    // Never reset a mutation still in flight: detaching its observer would
    // swallow the settle callbacks the completion paths rely on (a credential
    // swap mid-DELETE is exactly the swapped-credential delete case). A
    // pending mutation's own completion path owns its state from here — and
    // its reset latch stays unadvanced, so it still resets on settle.
    if (deleteResetEpochRef.current !== credentialEpoch && !deleteKey.isPending) {
      deleteResetEpochRef.current = credentialEpoch;
      deleteKey.reset();
    }
    if (updateResetEpochRef.current !== credentialEpoch && !updateKey.isPending) {
      updateResetEpochRef.current = credentialEpoch;
      updateKey.reset();
    }
  }, [credentialEpoch, deleteKey, updateKey]);
  // In-place route-hash change: the render-phase block in the form sync below
  // clears the sheet state before the new key paints, but the dirty-guard
  // refs and the mutation results live outside render values — a captured
  // discard action must never dispatch against the newly addressed key, and
  // key A's delete/save errors must not render as key B's. Same split latch
  // as the epoch effect above (reset forbidden mid-render, never while a
  // mutation is pending, deferred to its settle instead).
  const hashRefsEpochRef = useRef(hash);
  const deleteResetHashRef = useRef(hash);
  const updateResetHashRef = useRef(hash);
  useEffect(() => {
    if (hashRefsEpochRef.current !== hash) {
      hashRefsEpochRef.current = hash;
      pendingRemoveActionRef.current = null;
      discardAllowedRef.current = false;
    }
    if (deleteResetHashRef.current !== hash && !deleteKey.isPending) {
      deleteResetHashRef.current = hash;
      deleteKey.reset();
    }
    if (updateResetHashRef.current !== hash && !updateKey.isPending) {
      updateResetHashRef.current = hash;
      updateKey.reset();
    }
  }, [hash, deleteKey, updateKey]);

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
  // Only a *cleared* name blocks Save — and only when the server record had
  // a name to clear. A key that never had a name (the common label-only
  // record) seeds `name === ''` untouched, and the wire omits an untouched
  // name entirely — so gating every save on `nameError` would force
  // inventing a name just to disable a leaked unnamed key, the most urgent
  // save there is. Checking the server baseline too: touching then clearing
  // the Name field on an unnamed key returns it to its server value (the
  // wire omits it either way), and must not wedge Save forever behind
  // "A key needs a name." Clearing an *existing* name (touched, server name
  // present) still blocks, exactly as before.
  const blockingNameError =
    nameTouched && name.trim().length === 0 && (apiKey?.name ?? '').trim().length > 0
      ? nameError
      : null;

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
  // Picking Never over a server cadence the selector cannot express
  // ("yearly" seeds Never via `asResetChoice`) looks clean by comparison —
  // both sides map to 'never' — yet the user has made the choice the save
  // diff honours, and the on-screen warning already promises it will drop
  // the cadence. Compare the *wire* values, touched-gated so the untouched
  // seed over a reported cadence never reads dirty on its own.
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

  // Announce the clean→dirty edge once (WCAG 4.1.3): the "Unsaved changes"
  // header text is otherwise purely visual, and a screen-reader user gets
  // only each control's own value echo. Edge only — never per keystroke —
  // and not while a save is in flight (the controls are disabled then, so
  // no new edge can form; a failed save stays dirty with the previous
  // value already recorded). The first seed is clean by construction, so
  // mount never announces.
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
  if (apiKey && apiKey !== prevApiKey) {
    setPrevApiKey(apiKey);
    if (prevRouteHash !== hash) {
      setPrevRouteHash(hash);
      // In-place param change (deep link behind a presented sheet,
      // navigate-in-place) must not carry the previous key's sheet state,
      // pre-ticked sign-out acknowledgement or Saved banner onto this key:
      // the button-open ack reset and the epoch block both bypass this path.
      // Render-phase, so the resurrected sheet never paints — the settled
      // return hosting the sheets early-returns while `apiKey` is null, and
      // this runs before the new record's first paint. The dirty-guard refs
      // and mutation results reset in the hash effect above (forbidden
      // mid-render).
      setConfirmingDelete(false);
      setConfirmingDiscard(false);
      setDeleteAcknowledged(false);
      setSavedAt(null);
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

  const canSave = dirty && !capError && !blockingNameError && !updateKey.isPending;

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
    // While the post-delete probe runs the record is already gone
    // server-side: saving would PATCH a ghost (and its 404 would be
    // steamrollered by the completion pop). The controls are disabled too;
    // this is the handler-level belt.
    if (!apiKey || !effectiveHash || !canSave || deleteProbePending) return;
    const input: {
      name?: string;
      limit?: number | null;
      limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
      disabled?: boolean;
    } = {};
    // Capped again here (the field's `maxLength` is the first gate) so the
    // cap holds even on a platform that ignores the prop — by code points
    // at `KEY_NAME_MAX_LENGTH`, dropping unpaired surrogates, via the one
    // shared submit cap the Keys tab also uses, matching the read-side
    // cap. A UTF-16 unit slice would split an astral character straddling
    // the boundary into a lone surrogate.
    if (nameTouched && name.trim() !== (apiKey.name ?? '').trim())
      input.name = capKeyNameForSubmit(name.trim(), KEY_NAME_MAX_LENGTH);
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
    // Disabling the very key this app is connected with strands the stored
    // credential: every later verification 401s, and the disabled secret
    // cannot re-enable itself from inside the app. That save must not
    // announce a plain "Saved" — it says what just happened to the app's
    // own access and where recovery lives (openrouter.ai / another
    // management client), mirroring the warning above Save.
    const disablingConnected = input.disabled === true && isConnectedKey(apiKey, profile);
    // The connected match is a redacted-label heuristic (see
    // `isConnectedKey`): in the false-match case the connected credential in
    // this same form can simply toggle Disabled back off, so every recovery
    // clause is scoped to the case where it really is the connected key.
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
          // Announce only while this screen is still mounted and focused:
          // a save that lands after the user left must not speak "Saved"
          // over whatever screen is now on top (the afterDelete guard's
          // rule). The cache write already landed in the mutation hooks.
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
   * Close the delete sheet — unless the DELETE is in flight. While pending the
   * sheet is non-dismissible (scrim, X and hardware back all funnel here), and
   * the in-sheet Keep button goes through the same guard, so there is no path
   * that drops the sheet and then pops the stack from under the user when the
   * mutation lands (keys-models#5).
   */
  const handleCloseDelete = useCallback(() => {
    // The probe window counts too: the sheet stays up (non-dismissible)
    // until the credential verdict lands, exactly as during the DELETE.
    if (deleteKey.isPending || deleteProbePending) return;
    setConfirmingDelete(false);
  }, [deleteKey.isPending, deleteProbePending]);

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
      // Single flight: a converged re-delete (the first DELETE's reply lost
      // server-side, the user confirms again) must not start a second
      // probe/disconnect racing this one.
      if (afterDeleteInFlightRef.current) return;
      afterDeleteInFlightRef.current = true;
      try {
        // Deleting the credential this app is holding removes the app's own
        // access. Say so by actually doing it, rather than leaving a stored key
        // that now 401s on the next request.
        //
        // The cache goes with it. `disconnect()` already drops every cached
        // response, but this is the belt to that suspenders: the previous
        // account's key list (names, hashes, spend caps) must not survive a
        // sign-out and be served intact to whoever connects next.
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
          // The label match that brought us here is only a heuristic — two
          // keys can share a redacted label — so it never decides the sign-out
          // on its own. Probe the stored credential now that the DELETE has
          // landed: still valid (`GET /key` answers) means a same-label
          // *different* key was deleted and the session must survive;
          // unauthorized means the deleted key really was the connected one.
          // A transport failure is inconclusive: staying connected is the
          // recoverable error (the next foreground verify settles it), while a
          // spurious disconnect would strand a working session. The probe
          // itself never mutates the store — `fetchKeyInfo` reads the vault
          // credential at request time and changes nothing on failure.
          //
          // The sheet stays open for the whole probe: closing it here (the
          // previous shape) left a live, editable form for a key that no
          // longer exists for up to a minute (3 attempts × 20s + backoff)
          // with no busy state at all. `deleteProbePending` keeps the sheet
          // non-dismissible and disables Save/Delete/form controls until the
          // verdict lands; the bounded abort keeps the wait finite — an
          // aborted probe reads inconclusive and stays connected for the
          // next foreground verify to settle.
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
            // The credential swapped while the probe was in flight; whatever
            // is stored now is not ours to disconnect.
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
            // Announce only after the disconnect settles: saying "signed out"
            // before awaiting it told the user the credential was gone even
            // when the keychain clear then failed and it was still stored.
            // Mirror Settings' onDisconnect: a disconnect that left a store
            // error (e.g. the copied key could not be cleared from the
            // clipboard) is announced here, before navigating back — the Keys
            // tab's disconnected branch does not surface it. Stay put only
            // when the credential is still stored (the keychain clear failed
            // and the app is still connected), exactly as Settings stays. One
            // combined announcement when that error exists: two back-to-back
            // `say()` calls in one turn clobber — the web singleton overwrites
            // its live region synchronously and the native second announcement
            // replaces the first — so the signed-out fact must ride in the
            // same message or it is never heard.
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
          // No probe on this path: the sheet closes immediately, as before.
          setConfirmingDelete(false);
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
      } finally {
        afterDeleteInFlightRef.current = false;
        setDeleteProbePending(false);
      }
    },
    [connected, disconnect, queryClient, say]
  );

  const handleConfirmDelete = useCallback(() => {
    const effectiveHash = apiKey?.hash ?? (hashIsPlausible ? hash || null : null);
    // A save in flight blocks the delete at the handler as well as the
    // button: confirming mid-PATCH would let the late save resurrect the
    // deleted per-hash cache entry and announce "Saved" over the list.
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
      // `DELETE` of a key that is already gone answers 404 because the route
      // asserts `deleted === true`. That is the outcome the user asked for —
      // the reply to their first attempt can have been lost after the server
      // committed — so it takes the same path as success instead of leaving an
      // error on a sheet and a row on a list for a key that no longer exists.
      onError: (error) => {
        if (deleteIsConverged(error)) void afterDelete(captured);
      },
    });
  }, [apiKey, afterDelete, deleteKey, hash, hashIsPlausible, updateKey.isPending]);

  /* ------------------------------------------------------------- render -- */

  // Settled retryable-checking: status still 'checking', no profile, the
  // probe error retained. `useCredentialPending` also reports this settled
  // checking+error shape as pending (its selector includes it), so this
  // raw-triple branch deliberately precedes the pending skeleton branch
  // below: the user gets a retry (and pull-to-refresh) instead of a
  // skeleton, instead of falling through to the Management gate forever —
  // no retry, no pull-to-refresh, indefinitely offline at first launch.
  // Mirror the Keys tab's gate on the raw triple instead: the root reads
  // only the boolean error form, and `KeyDetailCheckingError` owns the
  // error-object and isRevalidating subscriptions (plus the retry latch).
  if (credentialStatus === 'checking' && profile === null && credentialHasError) {
    return <KeyDetailCheckingError />;
  }
  if (credentialPending) {
    // Pull-to-refresh acknowledges the gesture while the credential tier is
    // still resolving: the shared handler's tasks stay gated off until a
    // Management credential exists, so the pull settles the latch without
    // firing a credentialless request — but the gesture is no longer dead
    // for the whole resolve on a hung network.
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || query.isFetching || detail.isFetching}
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
  // Idle-excluded for a genuinely disabled query (so the implausible-hash
  // branch below still wins), but INCLUDED when the query is enabled this
  // commit: React Query's optimistic result reports `fetchStatus:'idle'`
  // in the very commit the list settles and flips `detailEnabled` on — the
  // fetch only starts in the post-commit effect. Without this the screen
  // fell through past the skeleton to the "no hash" EmptyState for one
  // commit on every beyond-page cold open (the residual hole in the
  // premature-error-flash guard).
  const detailLoading = detail.isPending && (detail.fetchStatus !== 'idle' || detailEnabled);

  // No record yet and a read still in flight: `KeyDetailPendingBranch` owns
  // the `useIsOnline` subscription and picks between the paused-offline
  // ErrorState and the bare skeleton, so this root never subscribes to
  // online flips a settled detail would otherwise re-render for.
  if (!apiKey && (listLoading || detailLoading)) {
    return (
      <KeyDetailPendingBranch
        paused={query.fetchStatus === 'paused' || detail.fetchStatus === 'paused'}
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || query.isFetching || detail.isFetching}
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

  if (!apiKey && detailFailed) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || query.isFetching || detail.isFetching}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={undefined}
      >
        <ErrorState
          error={detail.error as ApiError}
          onRetry={handleRefresh}
          busy={refreshBusy}
          paused={detail.fetchStatus === 'paused'}
        />
      </Screen>
    );
  }

  if (!apiKey && query.isError) {
    return (
      <Screen
        testID="key-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || query.isFetching || detail.isFetching}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={undefined}
      >
        <ErrorState
          error={query.error as ApiError}
          onRetry={handleRefresh}
          busy={refreshBusy}
          paused={query.fetchStatus === 'paused'}
        />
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
        <EmptyState
          title="Key not found"
          body="This link does not carry a recognisable key identifier, so the identifier itself was not looked up. Open the key from the Keys tab."
          action={<Button label="Back to keys" variant="secondary" onPress={handleBackToKeys} />}
        />
      </Screen>
    );
  }

  if (!apiKey) {
    return (
      <Screen testID="key-detail-screen">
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

  // The remaining figure beside the meter, clamped exactly like the meter
  // itself: derived from the summary's already-clamped `windowedSpend`
  // (`limit − windowedSpend` ∈ [0, limit]) rather than formatting the
  // server's raw `limit_remaining`, which can read negative in overshoot
  // ("-$5.00 remaining" beside a full meter) or past the cap ("$999.00
  // remaining" under "$0.00 of $50.00") — two adjacent lines that cannot
  // both be true. Only meaningful when the server reported a remaining
  // figure; the no-figure fallback (percent / unreported) is unchanged.
  const clampedRemaining =
    !uncapped && apiKey.limit_remaining !== null && apiKey.limit_remaining !== undefined
      ? apiKey.limit !== null && apiKey.limit !== undefined && keySummary.windowedSpend !== null
        ? apiKey.limit - keySummary.windowedSpend
        : null
      : null;

  // The one conditional serving claim for an uncapped key, shared by the
  // top notice, the inline warning under the selector and its announcement:
  // a disabled/expired key serves nothing, and an expiring-soon key stops
  // at expiry, so "until the balance runs out" is only promised when it is
  // the endpoint that will actually arrive first.
  // `disabled` is tri-state like the other softBool flags: absent/malformed
  // parses null, and an unreported flag must never read as enabled — neither
  // the green Active chip below nor the unconditional serving promise.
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
  // The top notice's balance sentence takes the same conditional: the
  // present-tense "can spend your entire balance" only when the key is
  // reported enabled and unexpired; otherwise prospective — a
  // disabled/expired/unreported key currently spends nothing.
  const uncappedBalanceClaim =
    isDisabledKey || disabledUnreported || expiry === 'expired'
      ? 'An uncapped key would be able to spend your entire balance if it were enabled and unexpired — set a cap and a reset period below if this key is not otherwise bounded.'
      : 'An uncapped key can spend your entire balance — set a cap and a reset period below if this key is not otherwise bounded.';

  // This edit disables the connected key (the diff `handleSave` will send):
  // the sign-out consequence gets its own warning above Save, because the
  // connected notice at the top warns only about deleting.
  const disablingConnected = connected && keyDisabled && keyDisabled !== (apiKey.disabled ?? false);

  // BYOK windows, shown only for a key that actually spends through BYOK —
  // a wall of $0.00 BYOK rows on every other key reconciles nothing. The
  // first window row expands the acronym once on this screen: BYOK spend
  // is billed to the user's own provider keys, not to OpenRouter credits.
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
        {/* The key's name as a heading: the native Stack title is not a
            heading-rotor stop, so without this a VoiceOver/keyboard user
            lands on chips and a redacted label with no element naming the
            key (keys tab precedent: `ScreenTitle` in every branch). Visually
            hidden — the Stack title already shows the name on screen. */}
        <Text accessibilityRole="header" style={liveRegionSrOnly}>
          {displayName(apiKey)}
        </Text>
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
          {/* Active only when the server actually reported the key enabled
              (`disabled === false`): an unreported flag wears no chip at
              all, mirroring the tri-state facts — never a green claim the
              API did not make. */}
          {apiKey.disabled === false && expiry !== 'expired' && expiry !== 'soon' ? (
            <Chip label="Active" tone="success" />
          ) : null}
          {/* No "No spend cap" chip: the meter below already states it
              ("No spend cap" over the spent figure), and two identical
              statements side by side read as a glitch, not emphasis. */}
          {uncapped ? null : <Chip label={`${formatMoney(apiKey.limit)} cap`} tone="neutral" />}
          {apiKey.is_management_key === true ? <Chip label="Management" tone="management" /> : null}
        </View>

        {/* The label caption is suppressed when it merely repeats the nav
            title: for a label-only key `displayName` falls back to the
            label, and stating it again directly under the chips read as a
            duplicate. It stays when a real name was chosen (title and
            label then differ) and when no label was returned at all. */}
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
          {/* Below-track line: the remaining figure, or "Spend unreported"
              when no fraction exists. When a capped key has no remaining
              figure to derive but a usable fraction does exist, there is
              no line at all — the meter caption above already states the
              spend against the cap, so a second "… of the cap used" line
              underneath only restates it. */}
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

      {/* At most one notice (keys-models#4): connected outranks uncapped
          outranks disabled; the losers are carried by their chips above, so
          alarm colour is spent once, on the fact that matters most. */}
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
          // The serving claim is conditional: a disabled or expired key
          // serves nothing (its chip says so), and the warning must not
          // assert the opposite of the state beside it.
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
              // Reserved slot at the same height: without it the header
              // grows a line when "Unsaved changes" appears and every field
              // below jumps. Hidden from assistive tech while empty.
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
            // 32 sits above any legitimate entry (`parseAmountInput`
            // rejects the rest); the slice covers platforms that ignore
            // `maxLength` — mirroring the Keys tab create sheet.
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
            // An unlisted server cadence reads as "Never" in the picker, and
            // the generic never-caption ("does not refill automatically")
            // would then assert a policy the server never set. While the
            // picker still reads Never over a reported cadence, the hint
            // carries the cadence verbatim instead (touched or not). The
            // hint never also repeats `resetCaption(reset)`: that sentence
            // is the caption under the reset picker directly below, and
            // stating it twice within ~120dp (create-sheet parity) is noise.
            hint={`OpenRouter rejects requests once the cap is reached.${
              reportedReset && reset === 'never'
                ? ` OpenRouter reports this cap as resetting ${reportedReset}.`
                : ''
            }`}
            footer={
              // Always rendered at caption height (empty when unparseable):
              // the echo line appearing/disappearing shifted the fields
              // below it, and the exact (non-compact) figure is the one the
              // reader compares digit by digit against what they typed.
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
                // Picking Never over a cadence the picker cannot express
                // makes the drop-it warning appear below — a material
                // consequence inserted silently is invisible to a screen
                // reader (WCAG 4.1.3). Speak it, stamped like the uncapped
                // warning so the clean→dirty announcement yields.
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
            {/* Suppressed while the hint above carries the verbatim
                cadence, so the two statements cannot contradict. */}
            {reportedReset && reset === 'never' ? null : (
              <Text variant="caption" tone="tertiary">
                {resetCaption(reset)}
              </Text>
            )}
            {reportedReset && resetTouched && reset === 'never' ? (
              // The server reports a cadence the picker cannot express, and
              // the hint above already states it verbatim — this warning
              // carries only the consequence, so the clause is not repeated
              // twice on one screen.
              <Text variant="caption" tone="warning">
                The options above cannot express that, so saving will set it to no reset period.
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Boxed like its TextField/Segmented siblings (BYOK/guardrails
            toggle-stack precedent): a bare radius-clipped row on the page
            ground read as an unboxed outlier with no resting container. */}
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

        {/* Disabling the connected key signs the app out and cannot be
            undone from inside the app — the consequence sits directly above
            the action that commits it, at the same prominence as the
            uncapped warning. The connected notice at the top warns only
            about deleting, so without this the adjacent toggle reads safe. */}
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
          style={{ minHeight: captionHeight }}
        >
          {savedAt ? savedMessage : ''}
        </Text>
      </Section>

      {/* Below the fold: usage windows, key facts and the danger zone mount
          only once the push transition has drained (see `useBelowFoldReady`)
          — their ~90 native views must not compete with the transition (or
          the strip/form above) in the first commit on a low-end phone. The
          discard sheet below stays mounted: the edit form above can invoke
          it immediately, and its return-focus invoker is the Save button. */}
      {belowFoldReady ? (
        <>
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
            {/* One surface at a time: while the sheet is open it covers this, so
            the same failure is rendered inside the sheet instead. */}
            {deleteError && !confirmingDelete ? <ErrorState error={deleteError} compact /> : null}
            <Button
              ref={deleteInvokerRef}
              label={`Delete ${displayName(apiKey)}`}
              variant="destructive"
              block
              leading={<Icon name="delete" size={16} />}
              // Disabled while a save is in flight, like every edit control:
              // confirming a delete mid-PATCH let the late save resurrect the
              // deleted cache entry and announce "Saved" over the list (the
              // handler guards too).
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
                {/* One danger slab, spent on the gating fact. The clients-fail
                consequence is demoted to a plain secondary caption beside
                the usage sentence below: two identical danger Notices back
                to back flattened the hierarchy and pushed the confirm
                toward the fold on small phones. */}
                <Notice
                  tone="danger"
                  title="This looks like the key this app is connected with"
                  body="It shares the redacted label of the connected key. If it is that key, deleting it signs this app out immediately, and screens that need a Management key stop loading until you connect a new one."
                />
                {/* Scaled friction for the sign-out case (keys-models#6): the
                acknowledgement must be switched on before Delete enables.
                Boxed in a RowGroup like the Disabled toggle (borderStrong
                on the sheet's elevated ground, BYOK/guardrails precedent). */}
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
            {/* The failure has to be readable *while the sheet is open* — a message
            rendered behind the modal was invisible, so a failed delete looked
            like a button that did nothing. */}
            {deleteError ? <ErrorState error={deleteError} compact announceOnMount /> : null}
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
