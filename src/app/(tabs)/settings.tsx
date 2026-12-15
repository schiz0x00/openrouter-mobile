/**
 * Settings — account, appearance, data, security, disconnect, about.
 *
 * The account card leads: which kind of key is connected determines what
 * the app can do. Security copy states limits plainly (the keychain is not
 * a boundary; uninstall is not a revoke; a Management key is account-admin),
 * with detail behind disclosures so controls stay above the essays.
 */

import { useOpenExternal } from '../../lib/external';
import { useQueryClient } from '@tanstack/react-query';
import Constants from 'expo-constants';
import { router, useFocusEffect } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import { AccessibilityInfo, Platform, View } from 'react-native';

import {
  Button,
  Chip,
  Disclosure,
  ErrorState,
  ListRow,
  NO_KEY_HEADLINES,
  NoKeyState,
  Notice,
  RowDivider,
  RowGroup,
  Screen,
  ScreenTitle,
  Section,
  SectionHeader,
  Segmented,
  Sheet,
  Skeleton,
  SkeletonPulse,
  Surface,
  Text,
  ToggleRow,
  type TextTone,
  announce,
} from '../../components/ui';
import { settleOrPaused } from '../../hooks/queries';
import { isPublicQueryKey } from '../../lib/storage/queryCache';
import { Icon, RowCheck, RowClose, RowExternal } from '../../components/ui/Icon';
import { useDisplayFontScale } from '../../components/ui/useDisplayFontScale';
import {
  CREDITS_URL,
  KEYS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_STATE,
  NOTIFICATIONS_URL,
  PRIVACY_SETTINGS_URL,
  can,
  type Capability,
} from '../../lib/api/capabilities';
import { ATTRIBUTION_HEADERS } from '../../lib/api/client';
import { maskApiKeyLabel } from '../../lib/analytics/series';
import { retryAfterRemainingMs } from '../../lib/api/errors';
import { formatLastUpdated, formatWaitDurationSpelled } from '../../lib/format/dates';
import {
  AFFILIATION_NOTICE,
  buildDataSummary,
  isLegalConfigured,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
} from '../../lib/legal';
import { clearAllLocalData, type ClearAllResult } from '../../lib/storage/clearAll';
import { currentCredentialSupersession } from '../../lib/storage/credentialSupersession';
import { isAppStorageWriteSuppressed } from '../../lib/storage/storageWriteSuppression';
import { useIsAppActive, useTabFocused, useTabWarm } from '../../hooks/useTabWarm';
import { useRetryWaiting } from '../../hooks/useRetryWaiting';
import {
  clearCredentialClearedTombstone,
  isEphemeralStorage,
  type CredentialTier,
} from '../../lib/storage/vault';
import {
  APP_VISIBILITY_READ_FAILED_DETAIL,
  APP_VISIBILITY_READING_DETAIL,
  APP_VISIBILITY_SAVE_FAILED_MESSAGE,
  useAppVisibilitySection,
  useAppVisibilityStore,
} from '../../state/appVisibility';
import {
  CLIPBOARD_CLEARED_MESSAGE,
  CLIPBOARD_CLEAR_ERROR_MESSAGE,
  isCredentialDisconnectInFlight,
  useCan,
  useCredentialStore,
  useIsRevalidating,
} from '../../state/credential';
import {
  haptics,
  useTheme,
  useThemePreference,
  type ThemePreference,
} from '../../theme/ThemeProvider';

const APP_VERSION = Constants.expoConfig?.version ?? 'unknown';

/** Computed once: the header list never changes. */
const ATTRIBUTION_ENTRIES = Object.entries(ATTRIBUTION_HEADERS);

const THEME_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

interface TierCopy {
  title: string;
  unlocks: string;
  cannot: string;
}

const TIER_COPY: Record<CredentialTier, TierCopy> = {
  regular: {
    title: 'Regular inference key',
    unlocks: 'Reads your key usage and limits, the model catalog, and one generation by id.',
    cannot:
      'Cannot read balance, the 30-day activity rollup, analytics, the list of keys, or the organization member list, and cannot manage BYOK provider credentials, workspace budgets or guardrails.',
  },
  management: {
    title: 'Management key',
    unlocks:
      'Reads balance, activity and analytics, and can create, edit and delete every API key. Also manages BYOK provider credentials, workspace budgets and guardrails; reads the organization member list.',
    cannot: 'Cannot run inference — OpenRouter rejects a Management key on /chat/completions.',
  },
};

/**
 * Capabilities this app surfaces for the connected tier. `completions.send`
 * is excluded from the granted list (the app has no completions screen);
 * for a Management key it appears in the not-available line instead.
 */
const CAPABILITY_ROWS: readonly { capability: Capability; label: string }[] = [
  { capability: 'key.introspect', label: 'Your key usage and limits' },
  { capability: 'models.catalog', label: 'Model catalog' },
  { capability: 'generation.detail', label: 'One generation, by id' },
  { capability: 'completions.send', label: 'Run completions' },
  { capability: 'credits.balance', label: 'Account balance' },
  { capability: 'activity.rollup', label: '30-day activity rollup' },
  { capability: 'analytics.query', label: 'Spend, per model, per key' },
  { capability: 'keys.manage', label: 'Create, edit and delete keys' },
  { capability: 'byok.manage', label: 'BYOK provider credentials' },
  { capability: 'workspaces', label: 'Workspaces and budgets' },
  { capability: 'organization.members', label: 'Organization members' },
  { capability: 'guardrails.manage', label: 'Guardrails' },
];

/** Short nouns for the one-line "not with this key" summary. */
const CAPABILITY_SHORT: Partial<Record<Capability, string>> = {
  'credits.balance': 'balance',
  'activity.rollup': 'activity',
  'analytics.query': 'analytics',
  'keys.manage': 'key management',
  'completions.send': 'inference',
  'byok.manage': 'BYOK credentials',
  workspaces: 'workspaces',
  'organization.members': 'organization members',
  'guardrails.manage': 'guardrails',
};

/**
 * Public cache entries the account refresh spares. Exact prefixes, so the
 * credential-scoped `['models','user',…]` entry is not spared by accident.
 */

export default function SettingsScreen() {
  const theme = useTheme();
  const [preference, setPreference, themePersistFailed] = useThemePreference();
  // The choice applies immediately: ThemeProvider persists it and resolves
  // every palette from it.
  const setHiddenFromMarketplace = useAppVisibilityStore((s) => s.setHidden);
  const queryClient = useQueryClient();

  const status = useCredentialStore((s) => s.status);
  const hydrated = useCredentialStore((s) => s.hydrated);
  const profile = useCredentialStore((s) => s.profile);
  const verify = useCredentialStore((s) => s.verify);
  const disconnect = useCredentialStore((s) => s.disconnect);

  // Retry-After ticks live only in leaf consumers (useRetryWaiting), never
  // the root, so a wait does not re-render the whole tree each second. The
  // root refresh handler still refuses early retries outright.

  const [dataNote, setDataNote] = useState<{ text: string; tone: TextTone } | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Button forwards its ref to its host Pressable, so refs attach directly:
  // Sheet restores accessibility focus to that host on dismiss.
  const disconnectInvokerRef = React.useRef<View | null>(null);
  const deleteInvokerRef = React.useRef<View | null>(null);

  // Capability gating lives in OrganizationSection (local useCan) so tier
  // flips do not re-execute the root.
  const epoch = useCredentialStore((s) => s.epoch);
  const [deleting, setDeleting] = useState(false);
  const [deleteResult, setDeleteResult] = useState<ClearAllResult | null>(null);
  const [wipeHadKey, setWipeHadKey] = useState(false);
  const prevProfileRef = React.useRef<typeof profile>(null);
  const prevEpochRef = React.useRef(epoch);
  React.useEffect(() => {
    // Clear stale notes when the episode changes (epoch bump), not only on
    // null->non-null: connect() bumps the epoch while retaining the old
    // profile, so account A's note would survive under account B.
    const episodeChanged = prevEpochRef.current !== epoch;
    prevEpochRef.current = epoch;
    if (profile !== null && (prevProfileRef.current === null || episodeChanged)) {
      setDataNote(null);
      setDeleteResult(null);
      setWipeHadKey(false);
    } else if (episodeChanged && prevProfileRef.current !== null && profile === null) {
      // Episode *end*: clear only the refresh note. Never deleteResult/
      // wipeHadKey — a wipe's own disconnect also lands here, and its
      // just-set result must survive.
      setDataNote(null);
    }
    prevProfileRef.current = profile;
  }, [profile, epoch]);

  // Single-entry latch: one push per focus, so a double-tap cannot stack
  // duplicate screens. Resets only on focus regain.
  const pushedRef = React.useRef(false);
  useFocusEffect(
    useCallback(() => {
      pushedRef.current = false;
    }, [])
  );
  const pushOnce = useCallback((route: Parameters<typeof router.push>[0]) => {
    if (pushedRef.current) return;
    pushedRef.current = true;
    router.push(route);
  }, []);
  const pushConnect = useCallback(() => pushOnce('/connect'), [pushOnce]);
  const pushConnectManagement = useCallback(
    () => pushOnce({ pathname: '/connect', params: { intent: 'management' } }),
    [pushOnce]
  );
  const pushOrganizationRoute = useCallback(
    (route: '/workspaces' | '/byok' | '/members' | '/guardrails') => pushOnce(route),
    [pushOnce]
  );

  // Failed external opens show a visible note under the tapped row (not
  // speech alone) and clear on the next attempt. The hook owns the
  // settlement token gating both the note and the announcement; `noteKey`
  // keys the note by row, since several rows share one destination.
  const { open: openExternalVisible, failedDest: failedExternalDest } = useOpenExternal({
    say: announce,
    clearOnStart: true,
  });

  // Announce a theme save failure on its false->true edge, only while this
  // tab is focused and the app is active (the ref is not advanced while
  // inactive, so it speaks once on return). Post-wipe suppression is not a
  // device failure and is never announced as one.
  const themeTabFocused = useTabFocused();
  const themeAppActive = useIsAppActive();
  const themeWritesSuppressed = isAppStorageWriteSuppressed();
  const themeSaveProblem = themePersistFailed || themeWritesSuppressed;
  const prevThemePersistFailedRef = React.useRef(themePersistFailed);
  React.useEffect(() => {
    if (!themeTabFocused || !themeAppActive) return;
    const prev = prevThemePersistFailedRef.current;
    prevThemePersistFailedRef.current = themePersistFailed;
    if (!prev && themePersistFailed) {
      announce('Theme choice could not be saved on this device — it may reset next launch.');
    }
  }, [themePersistFailed, themeTabFocused, themeAppActive]);

  const tier: CredentialTier | null = profile?.tier ?? null;
  const checking = status === 'checking';
  const [bulkRefreshing, setBulkRefreshing] = useState(false);

  // NativeTabs mounts every tab at launch; defer the heavy tree until warm
  // (first focus). Warmth latches and never un-renders.
  const warm = useTabWarm();

  /**
   * Shared refresh (pull-to-refresh and the DATA & PRIVACY button): re-verify,
   * then — only if the probe did not fail — invalidate account queries
   * (public catalog and key-info spared) and refetch. A failed probe skips
   * invalidation. Re-verify on the account card only checks the key.
   */
  const refreshInFlightRef = React.useRef(false);
  const refresh = useCallback(async () => {
    // Refuse while the store error's server-named wait runs: neither
    // pull-to-refresh nor the button may bypass the card's countdown.
    const currentError = useCredentialStore.getState().error;
    if (currentError && retryAfterRemainingMs(currentError) > 0) return;
    // A disconnect started on another screen claimed its token before the
    // counter below is captured, so the claim-delta check cannot see it.
    if (isCredentialDisconnectInFlight()) return;
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setDataNote(null);
    setBulkRefreshing(true);
    // Epoch guard: if a reconnect/disconnect supersedes this refresh while
    // its probe is in flight, the late settle must not invalidate or
    // announce for the previous account.
    const refreshEpoch = useCredentialStore.getState().epoch;
    const epochChanged = () => useCredentialStore.getState().epoch !== refreshEpoch;
    // Claim-time guard: supersession is claimed at operation start, but the
    // epoch moves only at settle. verify() claims exactly one token, so a
    // skipped probe is superseded-by-claim only when the counter advanced
    // by more than one (a second claim landed during the probe).
    const refreshSupersession = currentCredentialSupersession();
    const preRefreshErrorMessage = currentError?.message ?? null;
    // Retry the gated visibility read here too, so recovery does not depend
    // on an undiscoverable foreground sweep.
    void useAppVisibilityStore.getState().hydrate();
    let outcome: string = 'skipped';
    let matchedRefreshKeys: readonly (readonly unknown[])[] = [];
    const supersededByClaim = () =>
      outcome === 'skipped' && currentCredentialSupersession() > refreshSupersession + 1;
    try {
      outcome = await verify();
      // Only refetch when the probe did not fail. A skipped probe still
      // refreshes, unless it was superseded (epoch moved, or claim delta).
      if (!epochChanged() && !supersededByClaim() && outcome !== 'failed') {
        // Precompute matched keys so the verdict is scoped to this refresh.
        const refreshPredicate = (q: { queryKey: readonly unknown[] }) =>
          !isPublicQueryKey(q.queryKey) && !(q.queryKey[0] === 'key' && q.queryKey[1] === 'info');
        matchedRefreshKeys = queryClient
          .getQueryCache()
          .getAll()
          .filter(refreshPredicate)
          .map((q) => q.queryKey);
        await settleOrPaused(queryClient, [
          queryClient.invalidateQueries({ predicate: refreshPredicate }),
        ]);
      }
    } finally {
      refreshInFlightRef.current = false;
      setBulkRefreshing(false);
      // Superseded mid-refresh: writing this verdict would leave a wrong
      // note under the new account.
      if (epochChanged() || supersededByClaim()) return;
      const after = useCredentialStore.getState();
      // Partial = an active query this refresh refetched is errored, paused
      // or still fetching. Inactive errors retained until gcTime do not
      // count, and a paused refetch never lands an error, so it counts too.
      const partial = matchedRefreshKeys.some((key) => {
        const q = queryClient.getQueryCache().find({ queryKey: key, exact: true });
        return Boolean(
          q &&
          q.getObserversCount() > 0 &&
          (q.state.status === 'error' ||
            q.state.fetchStatus === 'paused' ||
            q.state.fetchStatus === 'fetching')
        );
      });
      let note: { text: string; tone: TextTone };
      let noteFromStoreError = false;
      if (after.status === 'disconnected') {
        note = { text: 'No account connected, so there is nothing to refresh.', tone: 'tertiary' };
      } else if (outcome === 'failed' || after.error) {
        note = {
          text: after.error?.message ?? 'Credential re-verification failed.',
          tone: 'danger',
        };
        noteFromStoreError = Boolean(after.error?.message);
      } else if (outcome === 'skipped') {
        note = partial
          ? {
              text: 'Credential check was already in progress, but some account data could not be refreshed.',
              tone: 'warning',
            }
          : {
              text: 'Credential check was already in progress — account data refreshed.',
              tone: 'tertiary',
            };
      } else {
        note = partial
          ? {
              text: 'Credential re-verified, but some data could not be refreshed.',
              tone: 'warning',
            }
          : {
              text: 'Credential re-verified and account data refreshed; public catalog kept.',
              tone: 'success',
            };
      }
      setDataNote(note);
      // Speak only when the account card will not: it announces a changed
      // error message itself when it was already mounted with an error.
      const cardAnnouncesError =
        noteFromStoreError &&
        preRefreshErrorMessage !== null &&
        after.error?.message !== preRefreshErrorMessage;
      if (!cardAnnouncesError) announce(note.text);
    }
  }, [queryClient, verify]);

  // Stable identity for both refresh call sites, so memoized leaves keep
  // bailing out.
  const handleRefresh = useCallback(() => {
    void refresh();
  }, [refresh]);

  // Synchronous single-flight guards: the disconnecting/deleting states are
  // render-based, so a second tap before they commit could re-enter. Only
  // the owning call clears its ref, in its own finally.
  const disconnectInFlightRef = React.useRef(false);
  const deleteInFlightRef = React.useRef(false);

  const onDisconnect = useCallback(async () => {
    if (disconnectInFlightRef.current) return;
    disconnectInFlightRef.current = true;
    setDisconnecting(true);
    setDisconnectError(null);
    try {
      // Gate on disconnect()'s boolean: ok:true with an error is the
      // clipboard-failure partial success; ok:false with no error is a
      // superseded disconnect that must not reset or navigate.
      const ok = await disconnect();
      if (!ok) {
        const message =
          useCredentialStore.getState().error?.message ??
          'The stored key could not be removed from this device.';
        setDisconnectError(message);
        announce(message);
        void haptics.warning();
        return;
      }
      const disconnectError = useCredentialStore.getState().error;
      announce(
        disconnectError
          ? `Disconnected. The key was removed from this device. ${disconnectError.message}`
          : 'Disconnected. The key was removed from this device.'
      );
      setHiddenFromMarketplace(false, { origin: 'reset' });
      void haptics.warning();
      setConfirmingDisconnect(false);
      router.replace('/connect');
    } finally {
      disconnectInFlightRef.current = false;
      setDisconnecting(false);
    }
  }, [disconnect, setHiddenFromMarketplace]);

  /**
   * The compliance wipe. `clearAllLocalData` reports what it could not
   * remove; that report is shown, not smoothed over. Does not navigate:
   * the account card flips to the no-key state in place.
   */
  const onDeleteAll = useCallback(async () => {
    if (deleteInFlightRef.current) return;
    deleteInFlightRef.current = true;
    setDeleting(true);
    const hadKeyAtWipe = useCredentialStore.getState().profile !== null;
    setWipeHadKey(hadKeyAtWipe);
    try {
      const result = await clearAllLocalData(queryClient);
      setDeleteResult(result);
      // Reconcile on the keychain result, not the aggregate: an unrelated
      // step failing must not leave Settings asserting a deleted key.
      if (result.keychainCleared) {
        // Idempotent second delete; the keychain catch is internal.
        await useCredentialStore.getState().disconnect();
        // The follow-up disconnect rewrites the tombstone/sentinel after
        // the sweep reported them removed. Clear the tombstone again
        // (best-effort, web-gated); the sentinel deliberately persists for
        // frozen sibling tabs (see crossTabWipe.ts).
        clearCredentialClearedTombstone();
      }
      // Theme is the app's own default, not account data. Reset either way.
      setPreference('system');
      // Same for marketplace visibility: it just went from storage, so it
      // must not keep applying from memory.
      setHiddenFromMarketplace(false, { origin: 'reset' });
      // Close on both outcomes: on partial failure the explanation is the
      // inline result note, which an open sheet would cover.
      setConfirmingDelete(false);
      if (result.ok) {
        void haptics.success();
        announce(
          `Deleted. ${describeWipe(result, hadKeyAtWipe)} ${NO_KEY_HEADLINES.disconnected}.`
        );
      } else {
        void haptics.warning();
        announce(
          'Could not delete everything. ' +
            (result.keychainCleared
              ? 'The API key has been removed from this device.'
              : 'The key may still be on this device.') +
            ' ' +
            (result.errors[0] ?? '')
        );
      }
    } finally {
      deleteInFlightRef.current = false;
      setDeleting(false);
    }
  }, [queryClient, setPreference, setHiddenFromMarketplace]);

  const showOrganization = profile !== null;

  // Granted = what this app surfaces for the tier (completions excluded,
  // see CAPABILITY_ROWS); lockedShort names the rest in one line.
  const grantedCapabilities = useMemo(
    () =>
      tier
        ? CAPABILITY_ROWS.filter(
            (row) => can(tier, row.capability) && row.capability !== 'completions.send'
          )
        : [],
    [tier]
  );
  const lockedShort = useMemo(
    () =>
      tier
        ? CAPABILITY_ROWS.filter((row) => !can(tier, row.capability))
            .map((row) => CAPABILITY_SHORT[row.capability] ?? row.label.toLowerCase())
            .filter(Boolean)
        : [],
    [tier]
  );

  // Memoized: the fallback summary is static unless ephemeral storage flips.
  const ephemeralStorage = isEphemeralStorage();
  // Scales the theme caption's reserved height (see minHeight below).
  const fontScale = useDisplayFontScale();
  const legalSummaryLines = useMemo(
    () => buildDataSummary(ephemeralStorage).split('\n'),
    [ephemeralStorage]
  );

  if (!warm) {
    return (
      <Screen testID="settings">
        <ScreenTitle title="Settings" />
        <Section gap={theme.spacing.md}>
          <SectionHeader title="ACCOUNT" />
          <AccountSkeleton />
        </Section>
      </Screen>
    );
  }

  return (
    <SettingsScreenShell
      bulkRefreshing={bulkRefreshing}
      checking={checking}
      refreshEnabled={Boolean(profile || status === 'checking')}
      onRefresh={handleRefresh}
    >
      <ScreenTitle title="Settings" />

      {/* ------------------------------------------------------- account -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="ACCOUNT" />

        <AccountSectionContent
          status={status}
          hydrated={hydrated}
          profile={profile}
          grantedCapabilities={grantedCapabilities}
          lockedShort={lockedShort}
          onConnect={pushConnect}
          onConnectManagement={pushConnectManagement}
          onOpenExternal={openExternalVisible}
          failedExternalDest={failedExternalDest}
        />
      </Section>

      <OrganizationSection show={showOrganization} onNavigate={pushOrganizationRoute} />

      {/* ---------------------------------------------------- appearance -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="APPEARANCE" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="bodyStrong">Theme</Text>
          <Segmented
            options={THEME_OPTIONS}
            value={preference}
            onChange={setPreference}
            style={{ marginTop: theme.spacing.md }}
            accessibilityLabel="Theme preference"
          />
          {/* minHeight reserves the tallest (System) caption branch, scaled
              by fontScale, so switching preference never resizes the card. */}
          <Text
            variant="caption"
            tone={themeSaveProblem ? 'warning' : 'tertiary'}
            style={{
              marginTop: theme.spacing.sm,
              minHeight: Math.ceil(4 * fontScale) * theme.type.caption.lineHeight,
            }}
          >
            {preference === 'system'
              ? `Following the system — currently ${theme.name === 'dark' ? 'dark' : 'light'}.`
              : `Always ${preference}.`}{' '}
            {themeWritesSuppressed
              ? 'Applies immediately, but it was not saved after the wipe — it is saved again when you reconnect; if you close the app first, it resets to System.'
              : themePersistFailed
                ? 'Applies immediately. The last change could not be saved on this device, so it may reset next launch.'
                : 'Applies immediately and is remembered on this device.'}
          </Text>
        </Surface>
      </Section>

      {/* ---------------------------------------------------- attribution -- */}
      {/* `hidden` is read only when a request creates a new app, so it can
          create an app unlisted but never un-hide a listed one. Header
          values render verbatim from client constants so they cannot drift. */}
      <AttributionSection />

      {/* ----------------------------------------------------------- data -- */}
      {/* Deep links are managed on the web; the disclosure repeats the
          standing prompt/response retention fact. */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="DATA & PRIVACY" />
        <Surface padding={theme.spacing.lg}>
          <DataPrivacyRefresh
            bulkRefreshing={bulkRefreshing}
            checking={checking}
            onRefresh={handleRefresh}
            dataNote={dataNote}
          />
        </Surface>

        <Surface padding={theme.spacing.lg}>
          <Text variant="bodyStrong">What OpenRouter keeps</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
            Prompts go to OpenRouter and your provider. Content is kept only if Input &amp; Output
            Logging was on — off by default.
          </Text>
          <Disclosure
            title="What OpenRouter keeps, in full"
            style={{ marginTop: theme.spacing.xs }}
          >
            <Text variant="caption" tone="tertiary">
              Prompts and responses go to OpenRouter and to the model provider your request is
              routed to. OpenRouter keeps their content only when Input &amp; Output Logging was on
              for that request — it is off by default, and a request that ran with it off left
              nothing to read and nothing to backfill. Individual providers keep their own retention
              and training policies, and some train on what they receive: that is between you and
              the provider, and this app can neither see it nor change it.
            </Text>
          </Disclosure>

          <Hairline />

          <Text variant="captionStrong" tone="tertiary">
            Managed on the web, not by this app
          </Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
            This app can&apos;t read or change these. Each opens openrouter.ai in your browser.
          </Text>
          <View style={{ marginTop: theme.spacing.sm }}>
            <ExternalLinkRow
              title="Prompt logging and privacy"
              url={PRIVACY_SETTINGS_URL}
              destination="openrouter.ai/settings/privacy"
              hint="Opens openrouter.ai in your browser, where logging and privacy are managed"
              divider
              onOpen={openExternalVisible}
              failedDest={failedExternalDest}
            />
            <ExternalLinkRow
              title="Notifications"
              url={NOTIFICATIONS_URL}
              destination="openrouter.ai/settings/notifications"
              hint="Opens openrouter.ai in your browser, where credit and key alerts are configured"
              divider
              onOpen={openExternalVisible}
              failedDest={failedExternalDest}
            />
            <ExternalLinkRow
              title="Credits and billing"
              url={CREDITS_URL}
              destination="openrouter.ai/settings/credits"
              hint="Opens openrouter.ai in your browser; this app has no purchase flow"
              onOpen={openExternalVisible}
              failedDest={failedExternalDest}
            />
          </View>
        </Surface>
      </Section>

      {/* ------------------------------------------------------- history -- */}
      {/* Activity is a root-stack route, not a tab, so this row is its only
          entry point. */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="HISTORY" />
        <RowGroup>
          <ListRow
            title="Look up a request"
            subtitle="Lookup by generation id; rollup needs a Management key"
            subtitleLines={3}
            navigates={Boolean(tier && can(tier, 'generation.detail'))}
            disabled={!tier || !can(tier, 'generation.detail')}
            onPress={() => {
              pushOnce('/activity');
            }}
            accessibilityHint={
              tier === 'management' && can(tier, 'generation.detail')
                ? 'Opens the request lookup and the 30-day activity rollup'
                : tier === 'regular' && can(tier, 'generation.detail')
                  ? 'Opens request lookup. The 30-day rollup needs a Management key'
                  : 'Connect a key to look up requests'
            }
          />
        </RowGroup>
        <Text variant="caption" tone="tertiary">
          No endpoint lists individual requests, so lookup needs the id. The rollup is an aggregate.
        </Text>
      </Section>

      {/* ------------------------------------------------------- security -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="SECURITY" />
        <Surface padding={theme.spacing.lg}>
          {profile ? (
            <>
              <StorageFacts />

              <Hairline />

              <SecurityFact
                noTopMargin
                title={
                  isEphemeralStorage() ? 'The key is in this session' : 'The key is on this device'
                }
                body={
                  isEphemeralStorage()
                    ? "Anyone who can run script in this browsing session can read it. It is held in memory only — any script or extension on this origin could read it; it isn't a boundary."
                    : "Anyone with an unlocked device can read it. The keychain helps; it isn't a boundary."
                }
              />
            </>
          ) : (
            <Text variant="caption" tone="secondary">
              {isEphemeralStorage()
                ? 'Once you connect a key, it is held in memory for this browsing session only — never written to disk, app storage or logs.'
                : 'Once you connect a key, it is stored on this device — in the platform keychain where available, never in app storage or logs.'}
            </Text>
          )}
          <SecurityFact title="Uninstalling is not a revoke" body={UNINSTALL_NOTE_SHORT} />
          <SecurityFact
            title="A Management key is account-admin access"
            body="It can create, edit and delete every API key. Treat it like an account password."
          />
          <Disclosure title="The full security picture" style={{ marginTop: theme.spacing.md }}>
            {profile ? (
              isEphemeralStorage() ? (
                <Text variant="caption" tone="tertiary">
                  Anyone who can run script on this origin — a script, an extension, or someone at
                  this unlocked browser session — can read the key while it is in memory. The web
                  build has no secure store to raise that bar. It does not create a boundary.
                </Text>
              ) : (
                <Text variant="caption" tone="tertiary">
                  Anyone with an unlocked device — or with malware or a jailbreak — can read it. The
                  platform keychain raises the bar against casual extraction. It does not create a
                  boundary, and this app is not sandboxed against an attacker who already owns the
                  phone.
                </Text>
              )
            ) : isEphemeralStorage() ? (
              <Text variant="caption" tone="tertiary">
                Once connected, the key is held in memory for this session only. Any script running
                on this origin could read it; there is no secure store on the web build.
              </Text>
            ) : (
              <Text variant="caption" tone="tertiary">
                Once connected, anyone with an unlocked device could read the stored key. The
                platform keychain raises the bar against casual extraction.
              </Text>
            )}
            <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
              {UNINSTALL_NOTE}
            </Text>
            <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
              A Management key can create, edit and delete every API key on the account, including
              the one you would use to recover it. Treat it like a password for the whole account,
              and give it a spend limit and an expiry.
            </Text>
          </Disclosure>
        </Surface>

        <Surface level="sunken" bordered padding={theme.spacing.lg}>
          <Text variant="bodyStrong">
            {profile ? 'Before you rely on this key' : 'Before you rely on a key'}
          </Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
            Keys are unlimited by default and don&apos;t expire. A spend cap limits a leaked
            key&apos;s damage.
          </Text>
          <View style={{ marginTop: theme.spacing.md }}>
            <ExternalLinkRow
              title="Set a spend limit on your keys"
              url={KEYS_URL}
              destination="openrouter.ai/settings/keys"
              hint="Opens openrouter.ai in your browser"
              divider
              onOpen={openExternalVisible}
              failedDest={failedExternalDest}
            />
            <ExternalLinkRow
              title="Review your Management keys"
              url={MANAGEMENT_KEYS_URL}
              destination="openrouter.ai/settings/management-keys"
              hint="Opens openrouter.ai in your browser"
              onOpen={openExternalVisible}
              failedDest={failedExternalDest}
            />
          </View>
        </Surface>
      </Section>

      {/* ----------------------------------------------------- disconnect -- */}
      {profile ? (
        <Section gap={theme.spacing.md}>
          <SectionHeader title="DISCONNECT" />
          <Surface padding={theme.spacing.lg}>
            <Text variant="callout" tone="secondary">
              {ephemeralStorage
                ? "Removes the key held for this browsing session only. It doesn't revoke the key at OpenRouter."
                : "Removes the key from this device only. It doesn't revoke the key at OpenRouter."}
            </Text>
            <Button
              ref={disconnectInvokerRef}
              label="Disconnect"
              variant="destructive"
              onPress={() => {
                // No manual haptic: Button fires the warning haptic for the
                // destructive variant. Disabled during a bulk refresh so
                // this screen cannot race the refresh's probe (see refresh).
                setDisconnectError(null);
                setConfirmingDisconnect(true);
              }}
              disabled={!profile || bulkRefreshing}
              block
              style={{ marginTop: theme.spacing.lg }}
              accessibilityHint="Asks for confirmation before removing the stored key"
            />
          </Surface>
        </Section>
      ) : null}

      {/* ------------------------------------------------------- privacy -- */}
      {/* The caveat is visible before confirmation, not only inside it:
          revoking the key at openrouter.ai is a standing fact. */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="PRIVACY" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="bodyStrong">Delete all local data</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
            {profile
              ? 'Removes the stored key, saved settings, and cached account data from this device.'
              : 'Removes saved settings and cached data from this device. Once you connect a key, it will be removed too.'}
          </Text>

          <Hairline />

          <Text variant="captionStrong" tone="danger">
            What this cannot delete
          </Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
            {profile
              ? 'Your account and the key itself stay at OpenRouter until you revoke the key there.'
              : 'Your account stays at OpenRouter; delete-all here only removes what this device stored.'}
          </Text>
          <Disclosure title="Why the key itself survives" style={{ marginTop: theme.spacing.xs }}>
            <Text variant="caption" tone="tertiary">
              Your OpenRouter account, and the API key itself. The key stays on your account and
              stays usable by anything else holding it until you delete it at openrouter.ai. This
              app can remove the copy on this device; only you can revoke the key.
            </Text>
          </Disclosure>
          <View style={{ marginTop: theme.spacing.sm }}>
            <ExternalLinkRow
              title="Revoke the key at openrouter.ai"
              url={profile?.tier === 'management' ? MANAGEMENT_KEYS_URL : KEYS_URL}
              destination={
                profile?.tier === 'management'
                  ? 'openrouter.ai/settings/management-keys'
                  : 'openrouter.ai/settings/keys'
              }
              noteKey="revoke-key"
              hint="Opens openrouter.ai in your browser so you can delete the key"
              onOpen={openExternalVisible}
              failedDest={failedExternalDest}
            />
          </View>

          {deleteResult ? (
            <Surface
              level="sunken"
              bordered
              padding={theme.spacing.md}
              style={{ marginTop: theme.spacing.md }}
            >
              <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
                <View style={{ width: theme.spacing.lg, paddingTop: theme.spacing.xxs }}>
                  {deleteResult.ok ? (
                    <RowCheck size={13} tone="success" />
                  ) : (
                    <RowClose size={13} tone="danger" />
                  )}
                </View>
                <Text
                  variant="caption"
                  tone={deleteResult.ok ? 'success' : 'danger'}
                  style={{ flex: 1 }}
                >
                  {deleteResult.ok
                    ? `Deleted. ${describeWipe(deleteResult, wipeHadKey)} ${NO_KEY_HEADLINES.disconnected}.`
                    : `Could not delete everything. ${
                        deleteResult.keychainCleared
                          ? 'The API key has been removed from this device and no account is connected.'
                          : 'The key may still be on this device.'
                      }`}
                </Text>
              </View>
              {deleteResult.ok
                ? null
                : deleteResult.errors.map((error, index) => (
                    <Text
                      key={`${index}-${error}`}
                      variant="caption"
                      tone="danger"
                      style={{
                        marginStart: theme.spacing.lg + theme.spacing.sm,
                        marginTop: index === 0 ? theme.spacing.xs : theme.spacing.md,
                      }}
                    >
                      {error}
                    </Text>
                  ))}
            </Surface>
          ) : null}

          <Button
            ref={deleteInvokerRef}
            label="Delete all local data"
            variant="destructive"
            onPress={() => {
              // No manual haptic (see Disconnect opener); disabled during a
              // bulk refresh so a wipe cannot race the refresh's probe.
              setConfirmingDelete(true);
            }}
            disabled={bulkRefreshing}
            block
            style={{ marginTop: theme.spacing.lg }}
            accessibilityHint="Asks for confirmation, then erases the key, app storage, and cached account data from this device"
          />
        </Surface>
      </Section>

      {/* --------------------------------------------------------- legal -- */}
      {/* The policy must be available in-app. With no host configured, one
          combined row expands to the substance in-app instead of 404ing. */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="LEGAL" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="caption" tone="secondary">
            An independent client — not affiliated with or endorsed by OpenRouter.
          </Text>
          <Disclosure title="Relationship with OpenRouter" style={{ marginTop: theme.spacing.xs }}>
            <Text variant="caption" tone="tertiary">
              {AFFILIATION_NOTICE}
            </Text>
          </Disclosure>

          <Hairline />

          {isLegalConfigured ? (
            <>
              <ExternalLinkRow
                title="Privacy policy"
                url={PRIVACY_POLICY_URL}
                hint="Opens the full privacy policy in your browser"
                divider
                onOpen={openExternalVisible}
                failedDest={failedExternalDest}
              />
              <ExternalLinkRow
                title="Terms of service"
                url={TERMS_OF_SERVICE_URL}
                hint="Opens the full terms of service in your browser"
                onOpen={openExternalVisible}
                failedDest={failedExternalDest}
              />
            </>
          ) : (
            <Disclosure title="Privacy & terms — shown in app">
              <Text variant="bodyStrong" accessibilityRole="header">
                What this app stores
              </Text>
              {legalSummaryLines.map((line, idx) => (
                <Text
                  key={idx}
                  variant="caption"
                  tone="secondary"
                  style={{
                    marginTop: idx === 0 ? theme.spacing.sm : theme.spacing.md,
                  }}
                >
                  {line}
                </Text>
              ))}
              <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
                OpenRouter&apos;s own terms and privacy policy govern your account, your usage and
                your billing.{' '}
                {tier === 'management'
                  ? 'This app reads your balance, usage, activity and analytics, the list of keys on the account, BYOK credential metadata, workspaces and their budgets, the organization member list, and guardrails and their assignments, and can also create, edit and delete API keys, create, enable, disable and delete bring-your-own-key provider credentials, create, edit and delete guardrails, and set or clear a workspace spending cap. It never writes to your usage, your balance or your activity.'
                  : tier === 'regular'
                    ? 'This app reads only your own key usage and limits, the public catalog and model endpoints, public provider listings for logos, and a single generation record you look up by id, including its stored prompt and completion content where OpenRouter stored it (Input & Output Logging on when the request ran). It cannot read your balance or change account settings.'
                    : 'With a Management key, this app can read your balance, usage, activity and analytics, the list of keys on the account, BYOK credential metadata, workspaces and their budgets, organization members, and guardrails and their assignments; with a regular key it reads that key’s usage and limits, the public catalog and endpoints, public provider listings for logos, and a single generation record you look up by id, including its stored prompt and completion content where OpenRouter stored it.'}
              </Text>
            </Disclosure>
          )}
        </Surface>
      </Section>

      {/* ---------------------------------------------------------- about -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="ABOUT" />
        <Surface padding={theme.spacing.lg}>
          <ListRow
            title="Version"
            value={APP_VERSION}
            valueTone="secondary"
            inset
            style={{ paddingVertical: 0 }}
            accessibilityLabel={`Version ${APP_VERSION}`}
          />

          <Hairline />

          <Text variant="caption" tone="secondary">
            This describes your connected key, not the screens in this app.
          </Text>
          <Disclosure title="What your key can do" style={{ marginTop: theme.spacing.xs }}>
            <Text variant="caption" tone="tertiary">
              This table describes the credential you connected, not the screens in this app.
              Outside the list above sits a property of the key alone:{' '}
              {tier === null
                ? 'a regular inference key can run completions, which this app has no screen for'
                : can(tier, 'completions.send')
                  ? 'it can run completions, which this app has no screen for'
                  : 'it cannot run completions — OpenRouter rejects a Management key on /chat/completions'}
              ; OpenRouter may also add capabilities this build does not know about. Everything the
              app shows comes from OpenRouter — the public API, plus (for provider logos only) the
              site&apos;s frontend provider list and a small static icon table. Figures are
              calculated from API values, never invented.
            </Text>

            <FactList
              ok={false}
              text="There is no endpoint that lists individual requests. This app cannot show a request history — only the 30-day activity rollup a Management key can read, and a single generation when you have its id."
            />
            <FactList
              ok={false}
              text="Prompts and completions are stored only when Input & Output Logging was on when the request ran. If it was off, the content is simply not there to read."
            />
            <FactList
              ok={false}
              text="The activity rollup and 7/30-day analytics cover completed UTC days and end yesterday. Totals for the previous 24 hours include the current hour to date — the chart shows completed hours only; the 90-day window is a rolling window ending now."
            />
            <FactList
              ok
              text="With a Management key, this app can change four things on your account: create, edit and delete API keys; create, enable, disable and delete bring-your-own-key provider credentials; set or clear a workspace spending cap; and create, edit and delete guardrails, including which keys and members each one governs. Workspaces themselves and their membership are created and edited at openrouter.ai — this app reads them. It never writes to your usage, your balance or your activity — every one of those is read-only here."
            />
          </Disclosure>

          <Button
            label="Open openrouter.ai"
            variant="secondary"
            leading={<RowExternal size={14} />}
            onPress={() => {
              void openExternalVisible('https://openrouter.ai', 'openrouter.ai');
            }}
            block
            style={{ marginTop: theme.spacing.lg }}
            accessibilityHint="Opens openrouter.ai in your browser"
          />
          <ExternalFailureNote destination="openrouter.ai" failedDest={failedExternalDest} />
        </Surface>
      </Section>

      {/* ------------------------------------------- destructive sheets -- */}
      {/* Both confirmations use the shared Sheet; while a mutation is in
          flight the sheet is not dismissible. */}
      <Sheet
        visible={confirmingDisconnect}
        onRequestClose={() => setConfirmingDisconnect(false)}
        dismissible={!disconnecting}
        returnFocus={{ ref: disconnectInvokerRef, label: 'Disconnect' }}
        title={
          ephemeralStorage
            ? 'Delete the key held for this browsing session?'
            : 'Delete the stored key from this device?'
        }
      >
        <Text variant="caption" tone="secondary">
          {`${ephemeralStorage ? 'This removes the key held for this browsing session.' : 'This removes the key from this device.'} Copies this app registered on the clipboard are cleared; a copy still on your clipboard from elsewhere may remain — clear it from your clipboard app. ${
            profile?.tier === 'management'
              ? 'Any key on the account can be re-created from openrouter.ai with your account password, so nothing is locked away from you.'
              : 'You will need to paste the key again to reconnect.'
          } It does not revoke the key at OpenRouter.`}
        </Text>
        {disconnectError ? (
          <Text variant="caption" tone="danger">
            {disconnectError}
          </Text>
        ) : null}
        <Button
          label="Cancel"
          variant="secondary"
          block
          onPress={() => {
            setConfirmingDisconnect(false);
            setDisconnectError(null);
          }}
          disabled={disconnecting}
        />
        <Button
          label="Disconnect"
          filledDanger
          testID="disconnect-confirm"
          block
          onPress={() => {
            void onDisconnect();
          }}
          loading={disconnecting}
          disabled={disconnecting}
          accessibilityHint="Removes the stored key from this device"
        />
      </Sheet>

      <Sheet
        visible={confirmingDelete}
        onRequestClose={() => setConfirmingDelete(false)}
        dismissible={!deleting}
        returnFocus={{ ref: deleteInvokerRef, label: 'Delete all local data' }}
        title="Delete all local data on this device?"
      >
        <Text variant="caption" tone="secondary">
          {profile
            ? 'This cannot be undone. You will need to paste a key again to reconnect.'
            : 'This cannot be undone. Saved settings and cached data will be removed from this device.'}
        </Text>
        {/* Inventory behind a disclosure so Cancel/Delete stay above the
            fold; the first bullet carries noTopMargin inside it. */}
        <Disclosure title="This removes">
          <FactList
            ok
            noTopMargin
            text={
              isEphemeralStorage()
                ? profile
                  ? 'The API key held in memory for this browsing session — the only copy this app holds.'
                  : 'Any key held in memory for this browsing session.'
                : profile
                  ? 'The API key stored on this device — the only copy this app holds.'
                  : 'Any stored key on this device.'
            }
          />
          <FactList
            ok
            text={
              isEphemeralStorage()
                ? 'Copies of the key this app registered on the clipboard; catalog and logo caches; and your marketplace-visibility choice. A copy still on your clipboard from elsewhere may remain — clear it from your clipboard app. On web this also deletes the one-way SHA-256 comparator held in sessionStorage so a reload could clear the clipboard.'
                : 'Copies of the key this app registered on the clipboard; catalog and logo caches; and your marketplace-visibility choice. A copy still on your clipboard from elsewhere may remain — clear it from your clipboard app.'
            }
          />
          <FactList
            ok
            text={
              isEphemeralStorage()
                ? 'The key label, key type and account id held in memory for this session.'
                : 'The saved key label, key type and account id from app storage.'
            }
          />
          <FactList
            ok
            text={
              profile?.tier === 'management'
                ? "Cached responses in memory, including your balance, the 30-day activity rollup, analytics, the list of keys on the account, the BYOK credential list, guardrails and their assignments, workspace budgets, generation records and any stored prompts/completions from generations you looked up, the organization member list (other people's email addresses), and the workspace list."
                : profile
                  ? 'Every cached response in memory for this key: its usage and limits, any generation record you looked up by id, and any stored prompt/completion content from those lookups.'
                  : 'Any cached responses in memory for the stored key.'
            }
          />
          <FactList ok text="Your theme preference, which resets to System." />
          <FactList
            ok={false}
            text="Not your OpenRouter account, and not the key itself — both live at openrouter.ai. Revoke the key there if you want it dead."
          />
        </Disclosure>
        <Button
          label="Cancel"
          variant="secondary"
          block
          onPress={() => setConfirmingDelete(false)}
          disabled={deleting}
        />
        <Button
          label="Delete everything"
          filledDanger
          testID="delete-confirm"
          block
          onPress={() => {
            void onDeleteAll();
          }}
          loading={deleting}
          disabled={deleting}
          accessibilityHint="Erases the key, app storage, and cached account data from this device"
        />
      </Sheet>
    </SettingsScreenShell>
  );
}

/* ------------------------------------------------------------ fragments -- */

/**
 * Reports what the wipe removed, in the user's terms with real counts, so a
 * wipe that removed nothing cannot claim otherwise.
 */
function describeWipe(result: ClearAllResult, hadKey: boolean): string {
  // Says "the key", not "keychain entry": there is no keychain on web.
  const stored = result.storageKeysRemoved.length;
  const parts: string[] = [];
  if (!hadKey && stored === 0) {
    parts.push('No stored key or app data was present to remove');
  } else if (hadKey) {
    parts.push(
      stored > 0
        ? `The key and ${stored} stored item${stored === 1 ? '' : 's'} removed`
        : 'The key removed'
    );
  } else {
    parts.push(
      `No stored key was present to remove; ${stored} stored item${stored === 1 ? '' : 's'} removed`
    );
  }
  if (result.queriesDiscarded > 0) {
    parts.push(
      `${result.queriesDiscarded} cached ${
        result.queriesDiscarded === 1 ? 'response' : 'responses'
      } cleared from memory`
    );
  }
  if (result.mutationsDiscarded > 0) {
    parts.push(
      `${result.mutationsDiscarded} cached change${result.mutationsDiscarded === 1 ? '' : 's'} discarded`
    );
  }
  // Capture-compare can only clear copies this app registered; claim only those.
  parts.push(
    'Copies of the key this app registered were cleared; a copy still on your clipboard from elsewhere may remain — clear it from your clipboard app'
  );
  // On web, browser HTTP-cache copies may persist until expiry; claim only
  // the in-app clearing there.
  parts.push(
    Platform.OS === 'web'
      ? 'The cached public catalog and cached logos were cleared from the app (your browser may keep copies until they expire)'
      : 'The cached public catalog and cached logos were cleared'
  );
  return `${parts.join('. ')}.`;
}

/** Full-width separator with the vertical rhythm every section divider uses. */
const Hairline = React.memo(function Hairline() {
  const theme = useTheme();
  return (
    <View
      style={{
        height: theme.hairline,
        backgroundColor: theme.colors.separator,
        marginVertical: theme.spacing.md,
      }}
    />
  );
});

/** The two skeleton cards shown before the account loads; `extraLine` matches the checking state. */
const AccountSkeleton = React.memo(function AccountSkeleton({
  extraLine = false,
}: {
  extraLine?: boolean;
}) {
  const theme = useTheme();
  return (
    <>
      <Surface padding={theme.spacing.lg}>
        <SkeletonPulse accessibilityLabel="Loading account" style={{ gap: theme.spacing.md }}>
          <Skeleton width="70%" height={18} />
          <Skeleton width="40%" height={13} />
          <Skeleton width="60%" height={18} style={{ marginTop: theme.spacing.md }} />
          <Skeleton width="85%" height={13} />
          <Skeleton width="65%" height={13} />
          {extraLine ? <Skeleton width="100%" height={13} /> : null}
          <Skeleton width={148} height={44} style={{ marginTop: theme.spacing.lg }} />
        </SkeletonPulse>
      </Surface>
      <Surface padding={theme.spacing.lg}>
        <SkeletonPulse accessibilityLabel={null} style={{ gap: theme.spacing.md }}>
          <Skeleton width="60%" height={13} />
          <Skeleton width="45%" height={13} />
          <Skeleton width="70%" height={13} />
          <Skeleton width="50%" height={13} />
        </SkeletonPulse>
      </Surface>
    </>
  );
});

/** One capability row: check glyph plus label, one accessibility stop. */
const CapabilityRow = React.memo(function CapabilityRow({ label }: { label: string }) {
  const theme = useTheme();
  return (
    <View
      accessible
      accessibilityLabel={`Available with this key: ${label}`}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: theme.spacing.sm,
        paddingVertical: theme.spacing.xxs,
      }}
    >
      <RowCheck size={16} tone="tertiary" />
      <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
        {label}
      </Text>
    </View>
  );
});

const StorageFacts = React.memo(function StorageFacts() {
  const theme = useTheme();
  const ephemeral = isEphemeralStorage();
  const storeName = Platform.select({
    ios: 'iOS Keychain',
    android: 'Android Keystore',
    default: 'the platform keychain',
  });

  const full = ephemeral
    ? 'Memory only, for this browsing session. The web build has no secure store, and the app will not fall back to localStorage — anything running on the origin could read it. Closing the tab forgets the key.'
    : `${storeName} on this device, and nowhere else. The app holds it in memory only for the life of the process; it is never written to app storage, a log line, or a URL.`;

  return (
    <>
      <Text variant="bodyStrong">Where this key is stored</Text>
      <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
        {ephemeral
          ? 'Memory only, for this browsing session — the web build has no secure store.'
          : `${storeName} on this device only, and nowhere else.`}
      </Text>
      <Disclosure title="How storage works" style={{ marginTop: theme.spacing.xs }}>
        <Text variant="caption" tone="tertiary">
          {full}
        </Text>
      </Disclosure>
    </>
  );
});

const UNINSTALL_NOTE_SHORT = isEphemeralStorage()
  ? 'Closing this tab forgets the key, but does not revoke it. Revoke it on openrouter.ai to be certain.'
  : Platform.OS === 'android'
    ? 'Uninstalling removes the on-device key, but does not revoke it. Revoke it on openrouter.ai to be certain.'
    : "Deleting the app doesn't reliably remove the key. Revoke it on openrouter.ai to be certain.";

const UNINSTALL_NOTE =
  Platform.OS === 'ios'
    ? 'On iOS the Keychain survives reinstalling this app under the same bundle id, so deleting the app does not reliably remove the key. To be certain it is gone, revoke it on openrouter.ai.'
    : Platform.OS === 'android'
      ? 'On Android, uninstalling this app removes the Keystore entry with it. Revoking the key on openrouter.ai is still the only way to be certain.'
      : 'Revoking the key on openrouter.ai is the only way to be certain it is gone.';

const SecurityFact = React.memo(function SecurityFact({
  title,
  body,
  noTopMargin = false,
}: {
  title: string;
  body: string;
  /** First fact after a divider: the divider already supplies the space above. */
  noTopMargin?: boolean;
}) {
  const theme = useTheme();
  return (
    <View style={noTopMargin ? undefined : { marginTop: theme.spacing.lg }}>
      <Text variant="captionStrong">{title}</Text>
      <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xxs }}>
        {body}
      </Text>
    </View>
  );
});

/** A bulleted yes/no line: check for "this happens", close for "not available". */
const FactList = React.memo(function FactList({
  ok,
  text,
  noTopMargin = false,
}: {
  ok: boolean;
  text: string;
  /** First bullet of a list whose container already supplies the space above. */
  noTopMargin?: boolean;
}) {
  const theme = useTheme();
  return (
    <View
      accessible
      accessibilityLabel={`${ok ? 'Available' : 'Not available'}: ${text}`}
      style={{
        flexDirection: 'row',
        gap: theme.spacing.sm,
        marginTop: noTopMargin ? undefined : theme.spacing.md,
      }}
    >
      <View style={{ width: theme.spacing.lg, paddingTop: theme.spacing.xxs }}>
        {ok ? <RowCheck size={13} tone="tertiary" /> : <RowClose size={13} tone="warning" />}
      </View>
      <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
        {text}
      </Text>
    </View>
  );
});

/**
 * Visible half of an external-open failure, under the tapped row, keyed by
 * `noteKey` (destination by default). Warning tone — it needs action.
 */
const ExternalFailureNote = React.memo(function ExternalFailureNote({
  destination,
  noteKey,
  failedDest,
}: {
  destination: string;
  noteKey?: string;
  failedDest: string | null;
}) {
  const theme = useTheme();
  if (failedDest === null || failedDest !== (noteKey ?? destination)) return null;
  return (
    <Text variant="caption" tone="warning" style={{ marginTop: theme.spacing.xs }}>
      Couldn&apos;t open that page — go to {destination} yourself.
    </Text>
  );
});

/**
 * An external `ListRow` plus its failure note (and optional divider): the
 * shape every web-managed link on this screen takes. `destination` defaults
 * to the URL without its scheme, matching the failure-note copy.
 */
const ExternalLinkRow = React.memo(function ExternalLinkRow({
  title,
  url,
  destination,
  noteKey,
  hint,
  divider = false,
  onOpen,
  failedDest,
}: {
  title: string;
  url: string;
  destination?: string;
  noteKey?: string;
  hint: string;
  divider?: boolean;
  onOpen: (url: string, destination: string, noteKey?: string) => Promise<boolean>;
  failedDest: string | null;
}) {
  const dest = destination ?? url.replace('https://', '');
  return (
    <>
      <ListRow
        title={title}
        external
        inset
        onPress={() => {
          void onOpen(url, dest, noteKey);
        }}
        accessibilityHint={hint}
      />
      <ExternalFailureNote destination={dest} noteKey={noteKey} failedDest={failedDest} />
      {divider ? <RowDivider inset={0} /> : null}
    </>
  );
});

/* ------------------------------------------- extracted sections -- */

/**
 * The ACCOUNT section body. Subscribes locally to volatile per-probe slices
 * so a verify re-renders this card, not the whole screen.
 */
const AccountSectionContent = React.memo(function AccountSectionContent({
  status,
  hydrated,
  profile,
  grantedCapabilities,
  lockedShort,
  onConnect,
  onConnectManagement,
  onOpenExternal,
  failedExternalDest,
}: {
  status: ReturnType<typeof useCredentialStore.getState>['status'];
  hydrated: boolean;
  profile: ReturnType<typeof useCredentialStore.getState>['profile'];
  grantedCapabilities: readonly { capability: Capability; label: string }[];
  lockedShort: readonly string[];
  /** Latched root navigations: one push per focus. */
  onConnect: () => void;
  onConnectManagement: () => void;
  onOpenExternal: (url: string, destination: string, noteKey?: string) => Promise<boolean>;
  failedExternalDest: string | null;
}) {
  const theme = useTheme();
  const lastVerifiedAt = useCredentialStore((s) => s.lastVerifiedAt);
  const storeError = useCredentialStore((s) => s.error);
  // Leaf-owned Retry-After tick: only this card re-renders on it.
  const { waiting: retryWaiting, remainingMs: retryRemainingMs } = useRetryWaiting(storeError);
  const verify = useCredentialStore((s) => s.verify);
  const retryClipboardClear = useCredentialStore((s) => s.retryClipboardClear);
  const [clipboardRetrying, setClipboardRetrying] = useState(false);
  const revalidating = useIsRevalidating();
  const tier: CredentialTier | null = profile?.tier ?? null;
  const verifying = status === 'checking' || revalidating;
  // Mask at the display boundary too: a restored profile can carry a raw
  // hash label, and the store masks only on a successful re-probe.
  const displayLabel = profile ? maskApiKeyLabel('', profile.label) : '';
  // Announce the outcome, but exactly one speaker: when the card's ErrorState
  // was already mounted with a changed message it speaks itself. 'invalid'
  // stays silent — the root announcer owns that transition.
  const onReverify = useCallback(async () => {
    const preVerifyErrorMessage = useCredentialStore.getState().error?.message ?? null;
    const outcome = await verify();
    if (outcome === 'verified') {
      announce('Key re-verified.');
    } else if (outcome === 'failed') {
      const after = useCredentialStore.getState();
      if (after.profile && after.status !== 'invalid' && after.error) {
        const cardAnnouncesError =
          preVerifyErrorMessage !== null && after.error.message !== preVerifyErrorMessage;
        if (!cardAnnouncesError) announce(after.error.message);
      }
    }
  }, [verify]);
  return (
    <>
      {status === 'disconnected' && hydrated && storeError ? (
        // Carded like every sibling ACCOUNT sub-state.
        <Surface padding={theme.spacing.lg}>
          <ErrorState
            error={storeError}
            compact
            align="start"
            onRetry={
              storeError.message === CLIPBOARD_CLEAR_ERROR_MESSAGE
                ? () => {
                    setClipboardRetrying(true);
                    void retryClipboardClear()
                      .then((cleared) => {
                        // Success is announced here; failure is written to the
                        // store and spoken by ErrorState's busy-ended edge.
                        if (cleared) announce(CLIPBOARD_CLEARED_MESSAGE);
                      })
                      .finally(() => setClipboardRetrying(false));
                  }
                : undefined
            }
            busy={clipboardRetrying}
          />
        </Surface>
      ) : null}
      {status === 'disconnected' && hydrated ? (
        <NoKeyState
          headline={NO_KEY_HEADLINES.disconnected}
          copy="Paste an OpenRouter API key to see usage, and — with a Management key — your balance, activity and analytics."
          primaryAction={
            <Button
              label="Connect a key"
              block
              onPress={onConnect}
              accessibilityHint="Opens the connect screen"
            />
          }
        />
      ) : null}

      {status === 'invalid' ? (
        <NoKeyState
          headline={NO_KEY_HEADLINES.invalid}
          copy="OpenRouter did not accept the stored key. Connect a different key to continue."
          primaryAction={
            <Button
              label="Connect a key"
              block
              onPress={onConnect}
              accessibilityHint="Opens the connect screen"
            />
          }
        />
      ) : null}

      {((status === 'checking' && !profile) || !hydrated) && !storeError ? (
        <>
          <AccountSkeleton extraLine />
        </>
      ) : null}

      {status === 'checking' && !profile && storeError ? (
        // Carded like its skeleton siblings; announceOnMount because this
        // replaces the skeletons when a cold-start check fails.
        <Surface padding={theme.spacing.lg}>
          <ErrorState
            error={storeError}
            onRetry={() => void verify()}
            busy={revalidating}
            compact
            align="start"
            announceOnMount
          />
        </Surface>
      ) : null}

      {profile ? (
        <Surface padding={theme.spacing.lg}>
          <View
            accessible
            accessibilityLabel={`Key label ${displayLabel}, ${profile.tier === 'management' ? 'Management key' : 'Regular key'}, ${formatLastUpdated(lastVerifiedAt)}`}
            style={{ flexDirection: 'row', alignItems: 'center' }}
          >
            <Icon name="key" size={20} tone="accent" />
            {/* Logical start margin, so the icon/label gap holds in RTL. */}
            <View style={{ flex: 1, marginStart: theme.spacing.md, minWidth: 0 }}>
              <Text variant="mono">{displayLabel}</Text>
              <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
                {formatLastUpdated(lastVerifiedAt)}
              </Text>
            </View>
            {/* A tier is a privilege level, not a warning: never amber. */}
            <Chip
              label={profile.tier === 'management' ? 'Management' : 'Regular'}
              tone={profile.tier === 'management' ? 'management' : 'neutral'}
            />
          </View>

          <Hairline />

          {/* No onRetry: Re-verify below is the single busy/disabled retry. */}
          {storeError ? <ErrorState error={storeError} compact align="start" /> : null}
          <View
            accessible
            accessibilityLabel={`${TIER_COPY[profile.tier].title}. ${TIER_COPY[profile.tier].unlocks} ${TIER_COPY[profile.tier].cannot}`}
            style={{ marginTop: theme.spacing.sm }}
          >
            <Text variant="bodyStrong">{TIER_COPY[profile.tier].title}</Text>
            {/* Secondary tone: for a Management key this line carries the
                riskiest fact (it can manage every key). */}
            {(
              [
                { ok: true, text: TIER_COPY[profile.tier].unlocks },
                { ok: false, text: TIER_COPY[profile.tier].cannot },
              ] as const
            ).map((line) => (
              <View
                key={line.text}
                style={{ flexDirection: 'row', gap: theme.spacing.sm, marginTop: theme.spacing.xs }}
              >
                <View style={{ width: theme.spacing.lg, paddingTop: theme.spacing.xxs }}>
                  {line.ok ? (
                    <RowCheck size={12} tone="tertiary" />
                  ) : (
                    <RowClose size={12} tone="warning" />
                  )}
                </View>
                <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
                  {line.text}
                </Text>
              </View>
            ))}
          </View>
          {/* Secondary, not primary: a connected key is not broken. */}
          <Button
            label="Re-verify key"
            variant="secondary"
            onPress={() => {
              void onReverify();
            }}
            loading={verifying}
            disabled={verifying || retryWaiting}
            style={{ alignSelf: 'flex-start', marginTop: theme.spacing.lg, minWidth: 148 }}
            accessibilityHint={
              retryWaiting
                ? `Try again in ${formatWaitDurationSpelled(retryRemainingMs)}`
                : 'Checks the stored key only — pull to refresh all data'
            }
          />
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xs }}>
            Checks the stored key only — pull to refresh all data.
          </Text>

          {/* `/connect` handles replacing the stored key; creating a
              Management key belongs on openrouter.ai. */}
          {profile.tier === 'regular' ? (
            <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.md }}>
              {/* `alert`: nested base-on-base, so the tone border marks the panel. */}
              <Notice
                tone="warning"
                alert
                title="Account-wide analytics and key management"
                body="Requires a Management key — account-admin access that can create, edit and delete every key."
              />
              <Button
                label={MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey}
                variant="secondary"
                onPress={onConnectManagement}
                accessibilityHint="Opens the connect screen to paste an existing Management key"
                style={{ alignSelf: 'flex-start' }}
              />
              <Button
                label={MANAGEMENT_REQUIRED_STATE.actions.createManagementKey}
                variant="secondary"
                onPress={() => {
                  void onOpenExternal(
                    MANAGEMENT_KEYS_URL,
                    'openrouter.ai/settings/management-keys',
                    'create-management-key'
                  );
                }}
                leading={<RowExternal size={14} />}
                accessibilityHint="Opens openrouter.ai in your browser to create a new Management key"
                style={{ alignSelf: 'flex-start' }}
              />
              <ExternalFailureNote
                destination="openrouter.ai/settings/management-keys"
                noteKey="create-management-key"
                failedDest={failedExternalDest}
              />
              <Disclosure title="Why a Management key is powerful">
                <Text variant="caption" tone="tertiary">
                  It is account-admin access — it can create, edit and delete every key on the
                  account, including the one that would let you recover it — so create it with an
                  expiry and a spend limit.{' '}
                  {isEphemeralStorage()
                    ? 'On this web build it is kept in memory only for this session, exactly like the key above — any script running on this origin could read it.'
                    : "It is kept in this device's keychain exactly like the key above."}{' '}
                  OpenRouter rejects it for inference. {UNINSTALL_NOTE_SHORT}
                </Text>
              </Disclosure>
            </View>
          ) : null}
        </Surface>
      ) : null}

      {tier ? (
        <Surface padding={theme.spacing.lg}>
          {grantedCapabilities.map((row) => (
            <CapabilityRow key={row.capability} label={row.label} />
          ))}
          {lockedShort.length > 0 ? (
            <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
              {`Not with this key: ${lockedShort.join(', ')}.`}
            </Text>
          ) : null}
        </Surface>
      ) : null}
    </>
  );
});

const OrganizationSection = React.memo(function OrganizationSection({
  show,
  onNavigate,
}: {
  show: boolean;
  /** Latched root navigation: one push per focus. */
  onNavigate: (route: '/workspaces' | '/byok' | '/members' | '/guardrails') => void;
}) {
  const theme = useTheme();
  const canManageWorkspaces = useCan('workspaces');
  const canManageByok = useCan('byok.manage');
  const canReadMembers = useCan('organization.members');
  const canManageGuardrails = useCan('guardrails.manage');
  if (!show) return null;
  return (
    <Section gap={theme.spacing.md}>
      <SectionHeader title="ORGANIZATION" />
      {!(canManageWorkspaces && canManageByok && canReadMembers && canManageGuardrails) ? (
        <Text variant="caption" tone="tertiary">
          All four need a Management key.
        </Text>
      ) : null}
      <RowGroup>
        <ListRow
          title="Workspaces and budgets"
          subtitle="Scopes and spending budgets"
          navigates={canManageWorkspaces}
          disabled={!canManageWorkspaces}
          onPress={() => onNavigate('/workspaces')}
          accessibilityHint={
            canManageWorkspaces
              ? 'Opens the workspaces screen, where you can read and set a per-workspace spending cap'
              : 'Requires a Management key'
          }
        />
        <ListRow
          title="Bring-your-own-key"
          subtitle="Upstream provider credentials"
          navigates={canManageByok}
          disabled={!canManageByok}
          onPress={() => onNavigate('/byok')}
          accessibilityHint={
            canManageByok
              ? 'Opens the bring-your-own-key screen, where you can add, enable, disable and remove provider credentials'
              : 'Requires a Management key'
          }
        />
        <ListRow
          title="Organization members"
          subtitle="Who can access the account"
          navigates={canReadMembers}
          disabled={!canReadMembers}
          onPress={() => onNavigate('/members')}
          accessibilityHint={
            canReadMembers
              ? "Opens the members screen for this account's organization, if it has one"
              : 'Requires a Management key'
          }
        />
        <ListRow
          title="Guardrails"
          subtitle="Limits on models, providers, regions"
          navigates={canManageGuardrails}
          disabled={!canManageGuardrails}
          onPress={() => onNavigate('/guardrails')}
          accessibilityHint={
            canManageGuardrails
              ? "Opens guardrail policies, which can refuse a request before it's charged for policy reasons"
              : 'Requires a Management key'
          }
        />
      </RowGroup>
    </Section>
  );
});

const AttributionSection = React.memo(function AttributionSection() {
  const theme = useTheme();
  const fontScale = useDisplayFontScale();
  // Forwarded to the ToggleRow root Pressable so a successful retry can
  // land focus on the switch.
  const visibilityToggleRef = React.useRef<View>(null);
  const {
    hidden: hiddenFromMarketplace,
    setHidden: setHiddenFromMarketplace,
    hydrated: visibilityHydrated,
    saveFailed: visibilitySaveFailed,
    readFailedUnknown,
    retryHydrate,
  } = useAppVisibilitySection();
  return (
    <>
      <Section gap={theme.spacing.md}>
        <SectionHeader title="ATTRIBUTION" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="bodyStrong">Sent with API requests</Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
            Sent on every client API request — account, public catalog, provider lists and the
            connect check. Logo image loads themselves send neither header.
          </Text>

          <View style={{ marginTop: theme.spacing.md }}>
            {ATTRIBUTION_ENTRIES.map(([header, value], index) => (
              <React.Fragment key={header}>
                {index > 0 ? <RowDivider inset={0} /> : null}
                <View
                  accessible
                  accessibilityLabel={`${header}: ${value}`}
                  style={{ paddingVertical: theme.spacing.sm, gap: theme.spacing.xxs }}
                >
                  <Text variant="caption" tone="secondary">
                    {header}
                  </Text>
                  <Text variant="mono" tone="primary">
                    {value}
                  </Text>
                </View>
              </React.Fragment>
            ))}
            <RowDivider inset={0} />
            <View
              accessible
              accessibilityLabel={`X-OpenRouter-App-Visibility: ${!visibilityHydrated ? 'unknown' : hiddenFromMarketplace ? 'hidden' : 'not sent'}`}
              style={{ paddingVertical: theme.spacing.sm, gap: theme.spacing.xxs }}
            >
              <Text variant="caption" tone="secondary">
                X-OpenRouter-App-Visibility
              </Text>
              {/* 'not sent' is a real value, so it gets mono like a header value. */}
              <Text variant="mono" tone="primary">
                {!visibilityHydrated ? 'unknown' : hiddenFromMarketplace ? 'hidden' : 'not sent'}
              </Text>
            </View>
          </View>

          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.md }}>
            For public rankings only — they don&apos;t affect access, charges, or who sees your
            requests.
          </Text>

          <Hairline />

          <ToggleRow
            ref={visibilityToggleRef}
            label="Create new apps unlisted"
            detail={
              visibilityHydrated
                ? 'Read only when a new app is created.'
                : readFailedUnknown
                  ? APP_VISIBILITY_READ_FAILED_DETAIL
                  : APP_VISIBILITY_READING_DETAIL
            }
            value={hiddenFromMarketplace}
            disabled={!visibilityHydrated}
            onToggle={setHiddenFromMarketplace}
            inset
          />
          {/* Slot reserved unconditionally, so a late flip fills it in place. */}
          <View
            style={{
              marginTop: theme.spacing.xs,
              minHeight: Math.max(36, Math.ceil(2 * fontScale) * theme.type.caption.lineHeight),
            }}
          >
            {readFailedUnknown ? (
              <Button
                variant="ghost"
                size="sm"
                label="Try again"
                accessibilityLabel="Try again: read your saved visibility choice"
                onPress={() => {
                  void retryHydrate().then(() => {
                    // The retry unmounts this button in the same commit, dropping
                    // focus; announce the recovery and move focus to the switch
                    // (web focus(), iOS setAccessibilityFocus; Android announce only).
                    const after = useAppVisibilityStore.getState();
                    if (after.hydrated && !after.readFailed) {
                      announce('Your saved visibility choice was read.');
                      const node = visibilityToggleRef.current;
                      if (node) {
                        if (Platform.OS === 'web') {
                          (node as { focus?: () => void }).focus?.();
                        } else if (Platform.OS === 'ios') {
                          AccessibilityInfo.setAccessibilityFocus(node as never);
                        }
                      }
                    }
                  });
                }}
                style={{ alignSelf: 'flex-start' }}
              />
            ) : null}
            {visibilitySaveFailed ? (
              <Text
                variant="caption"
                tone="warning"
                style={{ marginTop: readFailedUnknown ? theme.spacing.xs : 0 }}
              >
                {APP_VISIBILITY_SAVE_FAILED_MESSAGE}
              </Text>
            ) : null}
          </View>
          <Disclosure
            title="When the visibility header applies"
            style={{ marginTop: theme.spacing.xs }}
          >
            <Text variant="caption" tone="tertiary">
              Sends X-OpenRouter-App-Visibility: hidden, which OpenRouter reads only on the request
              that creates a brand-new app. It cannot un-hide an app that already exists — your app
              was likely created with your first request — and it changes nothing about attribution
              or your own analytics.
            </Text>
          </Disclosure>
        </Surface>
      </Section>
    </>
  );
});

const DataPrivacyRefresh = React.memo(function DataPrivacyRefresh({
  bulkRefreshing,
  checking,
  onRefresh,
  dataNote,
}: {
  bulkRefreshing: boolean;
  checking: boolean;
  onRefresh: () => void;
  dataNote: { text: string; tone: TextTone } | null;
}) {
  const theme = useTheme();
  // Leaf-owned Retry-After tick, same gate as the account card.
  const storeError = useCredentialStore((s) => s.error);
  const { waiting: refreshDisabled, remainingMs: refreshRemainingMs } = useRetryWaiting(storeError);
  const lastVerifiedAt = useCredentialStore((s) => s.lastVerifiedAt);
  const hasProfile = useCredentialStore((s) => s.profile !== null);
  const revalidating = useIsRevalidating();
  const refreshing = bulkRefreshing || ((checking || revalidating) && hasProfile);
  return (
    <>
      <ListRow
        title="Last verified"
        value={formatLastUpdated(lastVerifiedAt)}
        valueTone="secondary"
        inset
        style={{ paddingVertical: 0 }}
        accessibilityLabel={`Last verified, ${formatLastUpdated(lastVerifiedAt)}`}
      />
      <Button
        label="Refresh account data"
        variant="secondary"
        onPress={onRefresh}
        loading={refreshing}
        disabled={refreshDisabled || (!hasProfile && !checking)}
        block
        style={{ marginTop: theme.spacing.md }}
        accessibilityHint={
          refreshDisabled
            ? `Try again in ${formatWaitDurationSpelled(refreshRemainingMs)}`
            : hasProfile
              ? 'Re-verifies the key and refetches account data; the public catalog is kept'
              : checking
                ? 'Retries the credential check and refreshes account data'
                : 'Connect a key first'
        }
      />
      {dataNote ? (
        <Text variant="caption" tone={dataNote.tone} style={{ marginTop: theme.spacing.sm }}>
          {dataNote.text}
        </Text>
      ) : (
        <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
          Figures are snapshots from the last refresh, not live totals.
        </Text>
      )}
    </>
  );
});

/**
 * Screen frame subscribing to the volatile freshness slices so the root
 * body does not re-execute on every probe. Not memoized: `children` is a
 * fresh tree each render, so a memo could never bail.
 */
function SettingsScreenShell({
  bulkRefreshing,
  checking,
  refreshEnabled,
  onRefresh,
  children,
}: {
  bulkRefreshing: boolean;
  checking: boolean;
  refreshEnabled: boolean;
  onRefresh: () => void;
  children: React.ReactNode;
}) {
  // Leaf-owned Retry-After tick; the deadline rides along so Screen can
  // retire the disarm itself at expiry.
  const storeError = useCredentialStore((s) => s.error);
  const { waiting: refreshDisabled } = useRetryWaiting(storeError);
  const refreshDisabledUntil = storeError?.retryAfterUntil;
  const lastVerifiedAt = useCredentialStore((s) => s.lastVerifiedAt);
  const hasProfile = useCredentialStore((s) => s.profile !== null);
  const revalidating = useIsRevalidating();
  const refreshing = bulkRefreshing || ((checking || revalidating) && hasProfile);
  return (
    <Screen
      testID="settings"
      refreshTitle={formatLastUpdated(lastVerifiedAt)}
      onRefresh={refreshEnabled ? onRefresh : undefined}
      refreshing={refreshing}
      refreshDisabled={refreshDisabled}
      refreshDisabledUntil={refreshDisabledUntil}
    >
      {children}
    </Screen>
  );
}
