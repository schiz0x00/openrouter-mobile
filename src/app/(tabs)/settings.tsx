/**
 * Settings — account, appearance, data, security, disconnect, about.
 *
 * Two things this screen is for.
 *
 * The first is the account card: the app's central fact is *which kind of key
 * is connected*, and that fact is not a detail — a regular key and a Management
 * key unlock different halves of the product. So the tier is stated plainly,
 * and the exact capability set that follows from it is listed, rather than
 * leaving the user to discover it as a locked screen three tabs away. That
 * card opens the ACCOUNT group, because it is the screen's reason to exist;
 * the Organization admin links used to sit above it, so the first thing most
 * users saw was four greyed-out rows belonging to the other key type.
 *
 * The second is security, and the rule there is honesty over reassurance. The
 * platform keychain raises the bar against casual extraction; it does not draw
 * a boundary. Uninstalling does not reliably revoke an iOS key. A Management
 * key is full account-admin access. This screen says all of that — visibly in
 * a line or two, and in full behind a disclosure — because a settings screen
 * that only reassures is worse than one that does not exist.
 *
 * Prose budget: every explainer here is at most two visible lines. Clarity
 * that needs more than that goes behind `Disclosure`, so the controls a user
 * came to act on (Re-verify, Theme, the unlisted-apps toggle) outrank the
 * essays around them instead of blending into one grey wall.
 */

import { openExternalOrSay } from '../../lib/external';
import { useQueryClient } from '@tanstack/react-query';
import Constants from 'expo-constants';
import { router } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import { Platform, View } from 'react-native';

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
import { Icon } from '../../components/ui/Icon';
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
import { formatLastUpdated } from '../../lib/format/dates';
import {
  AFFILIATION_NOTICE,
  buildDataSummary,
  isLegalConfigured,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
} from '../../lib/legal';
import { clearAllLocalData, type ClearAllResult } from '../../lib/storage/clearAll';
import { useTabWarm } from '../../hooks/useTabWarm';
import { isEphemeralStorage, type CredentialTier } from '../../lib/storage/vault';
import { useAppVisibility, useAppVisibilityStore } from '../../state/appVisibility';
import { useCan, useCredentialStore, useIsRevalidating } from '../../state/credential';
import {
  haptics,
  useTheme,
  useThemePreference,
  type ThemePreference,
} from '../../theme/ThemeProvider';

const APP_VERSION = Constants.expoConfig?.version ?? 'unknown';

/** Hoisted: recomputing these on every root render was pure waste. */
const ATTRIBUTION_ENTRIES = Object.entries(ATTRIBUTION_HEADERS);

const THEME_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

interface TierCopy {
  title: string;
  /** Visible unlocks line — two lines at most. */
  unlocks: string;
  /** Visible cannot line — two lines at most, secondary tone (see below). */
  cannot: string;
}

const TIER_COPY: Record<CredentialTier, TierCopy> = {
  regular: {
    title: 'Regular inference key',
    unlocks: 'Reads your key usage and limits, the model catalog, and one generation by id.',
    cannot:
      'Cannot read balance, the 30-day activity rollup, analytics, or the list of keys, and cannot manage BYOK provider credentials, workspace budgets, organization members or guardrails.',
  },
  management: {
    title: 'Management key',
    unlocks:
      'Reads balance, activity and analytics, and can create, edit and delete every API key. Also manages BYOK provider credentials, workspace budgets, organization members and guardrails.',
    cannot: 'Cannot run inference — OpenRouter rejects a Management key on /chat/completions.',
  },
};

/**
 * What the connected **key** can do on OpenRouter's API — not what this app
 * does with it.
 *
 * The distinction is load-bearing for one row. `completions.send` is a real
 * capability of a regular inference key and a real impossibility for a
 * Management key, but this app has no completions surface at all, so "Run
 * completions" under a heading about what the API can tell *this app* reads as
 * a promise the app cannot keep. The summary below therefore lists only what
 * this app surfaces for the connected tier, and the About disclosure repeats
 * the distinction so the table cannot be skimmed into a claim about the
 * product.
 *
 * One summary card, check glyphs in the tertiary tone, labels in secondary:
 * the previous eight rows spent bright success green and undifferentiated
 * "Unlocked" labels on a binary fact the user checks once, and a plus glyph
 * read as "add" rather than "granted".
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
 * Public, credential-free cache entries the account refresh must spare:
 * the models catalog, provider icons and public model records. Exact
 * prefixes, so the credential-scoped `['models','user',…]` entry (which the
 * app does not currently read) is NOT spared by a blanket `models` prefix.
 */

export default function SettingsScreen() {
  const theme = useTheme();
  const [preference, setPreference] = useThemePreference();
  // The preference genuinely applies: ThemeProvider persists it and resolves
  // every palette from it, so the Segmented stays a real control — with a
  // caption that says it applies now, instead of undercutting itself.
  const setHiddenFromMarketplace = useAppVisibilityStore((s) => s.setHidden);
  const [visibilityRetryFailed, setVisibilityRetryFailed] = useState(false);
  const queryClient = useQueryClient();

  const status = useCredentialStore((s) => s.status);
  const hydrated = useCredentialStore((s) => s.hydrated);
  const profile = useCredentialStore((s) => s.profile);
  const verify = useCredentialStore((s) => s.verify);
  const disconnect = useCredentialStore((s) => s.disconnect);

  const [dataNote, setDataNote] = useState<{ text: string; tone: TextTone } | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Sheet return-focus targets: the Button invokers do not forward refs, so
  // each is wrapped in a plain View held here; Sheet moves accessibility
  // focus back to it (and announces its label) when the sheet dismisses.
  const disconnectInvokerRef = React.useRef<View | null>(null);
  const deleteInvokerRef = React.useRef<View | null>(null);

  // Per-capability gating (`useCan` x4) lives in OrganizationSection, which
  // subscribes locally so tier flips do not re-execute the whole root (#7).
  // Epoch subscription drives the stale-note clearing below (#22).
  const epoch = useCredentialStore((s) => s.epoch);
  const [deleting, setDeleting] = useState(false);
  const [deleteResult, setDeleteResult] = useState<ClearAllResult | null>(null);
  const [wipeHadKey, setWipeHadKey] = useState(false);
  const prevProfileRef = React.useRef<typeof profile>(null);
  const prevEpochRef = React.useRef(epoch);
  React.useEffect(() => {
    // #22: clear stale wipe/refresh notes on credential-episode change, not
    // only on null->non-null. connect() bumps the epoch while retaining the
    // old profile during its check, then swaps in the new one — so a note
    // from account A survived under account B. A wipe's disconnect bumps
    // the epoch too, but with profile null, so the just-set delete result
    // survives until reconnect (the null->non-null clear below).
    const episodeChanged = prevEpochRef.current !== epoch;
    prevEpochRef.current = epoch;
    if (profile !== null && (prevProfileRef.current === null || episodeChanged)) {
      setDataNote(null);
      setDeleteResult(null);
      setWipeHadKey(false);
    }
    prevProfileRef.current = profile;
  }, [profile, epoch]);

  const tier: CredentialTier | null = profile?.tier ?? null;
  const checking = status === 'checking';
  const [bulkRefreshing, setBulkRefreshing] = useState(false);

  // Blurred-tab gate, following the `useTabWarm` pattern the other tabs use
  // to hold their first fetches: `NativeTabs` mounts every tab at launch, so
  // without it this screen's heavy tree — ten sections, disclosures and both
  // destructive sheets — rendered on cold start even if Settings was never
  // opened. Settings has no queries of its own to enable-gate (it reads the
  // credential store and theme), so deferring the tree until warm — first
  // focus, or `useTabWarm`'s settled latch — is the whole gate; the light
  // placeholder below is all that renders before then. Warmth latches and
  // never un-renders the tree.
  const warm = useTabWarm();

  /**
   * The one refresh behaviour, shared by pull-to-refresh and the DATA & PRIVACY
   * button: re-verify the credential first, then — only when the probe did not
   * fail — invalidate the matching account queries (public catalog and key-info
   * spared) and refetch them. A failed probe skips invalidation entirely. The
   * identity card's Re-verify is a different, narrower action (check the stored
   * key only) and says so in its hint and caption.
   */
  const refreshInFlightRef = React.useRef(false);
  const refresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setDataNote(null);
    setBulkRefreshing(true);
    // #24: Settings' own refresh retries the gated visibility read, instead
    // of leaving recovery to an undiscoverable foreground sweep.
    void useAppVisibilityStore
      .getState()
      .hydrate()
      .then(() => {
        setVisibilityRetryFailed(!useAppVisibilityStore.getState().hydrated);
      })
      .catch(() => setVisibilityRetryFailed(true));
    let outcome: string = 'skipped';
    let matchedRefreshKeys: readonly (readonly unknown[])[] = [];
    try {
      outcome = await verify();
      // Only refetch account data when the probe did not fail; invalidating
      // after a rejected key is wasted work. A skipped probe (already
      // checking) still refreshes the data it can.
      if (outcome !== 'failed') {
        // #8: precompute the matched keys (invalidateQueries does not return
        // them) so the verdict below can be scoped to this refresh instead
        // of flagging any stale inactive error anywhere in the cache.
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
      const after = useCredentialStore.getState();
      let note: { text: string; tone: TextTone };
      if (after.status === 'disconnected') {
        note = { text: 'No account connected, so there is nothing to refresh.', tone: 'tertiary' };
      } else if (outcome === 'failed' || after.error) {
        note = {
          text: after.error?.message ?? 'Credential re-verification failed.',
          tone: 'danger',
        };
      } else if (outcome === 'skipped') {
        note = {
          text: 'Credential check was already in progress — account data refreshed.',
          tone: 'tertiary',
        };
      } else {
        const partial = matchedRefreshKeys.some((key) => {
          const q = queryClient.getQueryCache().find({ queryKey: key, exact: true });
          // Only an *active* query this refresh refetched counts: an inactive
          // errored query retained until gcTime must not report partial
          // failure on every refresh for 5-30 minutes (#8).
          return Boolean(q && q.getObserversCount() > 0 && q.state.status === 'error');
        });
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
      announce(note.text);
    }
  }, [queryClient, verify]);

  const onDisconnect = useCallback(async () => {
    setDisconnecting(true);
    setDisconnectError(null);
    try {
      // Gate on disconnect()'s documented boolean, not the store error (#1):
      // ok:true with an error is the clipboard-failure partial success
      // (already disconnected — /connect is built to show that seeded error),
      // while ok:false with no error is a superseded disconnect that must
      // NOT reset the new account's visibility choice or navigate away.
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
      setHiddenFromMarketplace(false);
      void haptics.warning();
      setConfirmingDisconnect(false);
      router.replace('/connect');
    } finally {
      setDisconnecting(false);
    }
  }, [disconnect, setHiddenFromMarketplace]);

  /**
   * The compliance wipe. Three surfaces, one action, and no silent partial
   * failure: `clearAllLocalData` reports what it could not remove, and that
   * report is shown rather than smoothed over.
   *
   * Deliberately does not navigate. Disconnecting flips the account card at
   * the top of this same screen to the shared no-key state, which is clearer
   * feedback than a redirect, and it leaves the result note readable.
   */
  const onDeleteAll = useCallback(async () => {
    setDeleting(true);
    const hadKeyAtWipe = useCredentialStore.getState().profile !== null;
    setWipeHadKey(hadKeyAtWipe);
    try {
      const result = await clearAllLocalData(queryClient);
      setDeleteResult(result);
      // Reconcile on the *keychain* result, not the aggregate one.
      // `clearAllLocalData` always calls `clearCredential()` and reports
      // whether the keychain delete threw; gating the store update on
      // `result.ok` meant a failure in some unrelated step (AsyncStorage, the
      // query cache) left Settings asserting a connected key that had just
      // been deleted from the device — with the account card, the unlocked
      // capability rows and the Disconnect button all still live for it.
      if (result.keychainCleared) {
        // Idempotent second delete; it cannot throw, the keychain catch is
        // internal, so this adds no failure path.
        await useCredentialStore.getState().disconnect();
      }
      // Theme is the app's own default, not account data. Reset either way.
      setPreference('system');
      // Same for the marketplace-visibility preference: it is this app's own
      // setting, it just went from storage, and leaving it applied in memory
      // would keep sending a header derived from a value the user was told had
      // been deleted.
      setHiddenFromMarketplace(false);
      // Close on *both* outcomes: on a partial failure the explanation is
      // the inline result note in the PRIVACY section, and a still-open
      // confirmation sheet would cover exactly the text that says what
      // failed, leaving only a re-enabled retry button with no reason.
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
      setDeleting(false);
    }
  }, [queryClient, setPreference, setHiddenFromMarketplace]);

  const showOrganization = profile !== null;

  // Capability summary for the connected tier: what this app surfaces, as
  // quiet check rows, and what this key cannot do in one line. `completions`
  // is excluded from the granted list on purpose (see CAPABILITY_ROWS above);
  // for a Management key it appears in the not-available line instead.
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

  if (!warm) {
    return (
      <Screen testID="settings">
        <ScreenTitle title="Settings" />
        <Section gap={theme.spacing.md}>
          <SectionHeader title="ACCOUNT" />
          <Surface padding={theme.spacing.lg}>
            <SkeletonPulse accessibilityLabel="Loading account" style={{ gap: theme.spacing.md }}>
              <Skeleton width="70%" height={18} />
              <Skeleton width="40%" height={13} />
              <Skeleton width="60%" height={18} style={{ marginTop: theme.spacing.md }} />
              <Skeleton width="85%" height={13} />
              <Skeleton width="65%" height={13} />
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
        </Section>
      </Screen>
    );
  }

  return (
    <SettingsScreenShell
      bulkRefreshing={bulkRefreshing}
      checking={checking}
      refreshEnabled={Boolean(profile || status === 'checking')}
      onRefresh={() => void refresh()}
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
        />
      </Section>

      <OrganizationSection show={showOrganization} />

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
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
            {preference === 'system'
              ? `Following the system — currently ${theme.name === 'dark' ? 'dark' : 'light'}.`
              : `Always ${preference}.`}{' '}
            Applies immediately and is remembered on this device.
          </Text>
        </Surface>
      </Section>

      {/* ---------------------------------------------------- attribution -- */}
      {/*
        Spec §7.2: "App attribution status (HTTP-Referer / X-OpenRouter-Title)
        and the X-OpenRouter-App-Visibility: hidden toggle."

        The toggle's copy is the whole point of the section, because the name
        overstates the control. `hidden` is read by OpenRouter *only when the
        request creates a brand-new app* `[auth-keys-oauth §9.4]`, so it can
        create an app unlisted and can never un-hide one that is already
        listed. Saying "hide my app" and leaving it at that would be a promise
        the API does not make: a user who toggles it after connecting an
        account has almost certainly already created the app with the first
        request, and would believe they had disappeared from the rankings.

        The two header values are printed verbatim from the client's own
        constants rather than restated here, so the disclosure cannot drift
        from the wire. They render as definition rows — secondary label left,
        mono value right — so the pairs scan as data, not prose; the essay
        sits below them, trimmed to two lines, with the full caveat behind a
        disclosure beside the toggle it qualifies.
      */}
      <AttributionSection visibilityRetryFailed={visibilityRetryFailed} />

      {/* ----------------------------------------------------------- data -- */}
      {/*
        §7.2 (Settings): "Data & privacy: retention posture, the
        prompt/response disclosure, deep links to
        openrouter.ai/settings/privacy, /settings/notifications,
        /settings/credits."

        The three URLs already lived in `capabilities.ts` as "§7.2's Settings
        deep links" and nothing imported them, so the section was mandated copy
        that had never been written. The disclosure is §4.4's sixth warning —
        agreed to at first run, and repeated here because it is a standing fact
        about every request, not a one-time consent.
      */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="DATA & PRIVACY" />
        <Surface padding={theme.spacing.lg}>
          <DataPrivacyRefresh
            bulkRefreshing={bulkRefreshing}
            checking={checking}
            onRefresh={() => void refresh()}
            dataNote={dataNote}
          />
        </Surface>

        <Surface padding={theme.spacing.lg}>
          <Text variant="bodyStrong">What OpenRouter keeps</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
            Prompts go to OpenRouter and your provider. Content is kept only if I/O Logging was on —
            off by default.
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

          <View
            style={{
              height: theme.hairline,
              backgroundColor: theme.colors.separator,
              marginVertical: theme.spacing.md,
            }}
          />

          <Text variant="captionStrong" tone="tertiary">
            Managed on the web, not by this app
          </Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
            This app can&apos;t read or change these. Each opens openrouter.ai in your browser.
          </Text>
          <View style={{ marginTop: theme.spacing.sm }}>
            <ListRow
              title="Prompt logging and privacy"
              external
              inset
              onPress={() => {
                void openExternalOrSay(
                  PRIVACY_SETTINGS_URL,
                  announce,
                  'openrouter.ai/settings/privacy'
                );
              }}
              accessibilityHint="Opens openrouter.ai in your browser, where logging and privacy are managed"
            />
            <RowDivider inset={0} />
            <ListRow
              title="Notifications"
              external
              inset
              onPress={() => {
                void openExternalOrSay(
                  NOTIFICATIONS_URL,
                  announce,
                  'openrouter.ai/settings/notifications'
                );
              }}
              accessibilityHint="Opens openrouter.ai in your browser, where credit and key alerts are configured"
            />
            <RowDivider inset={0} />
            <ListRow
              title="Credits and billing"
              external
              inset
              onPress={() => {
                void openExternalOrSay(CREDITS_URL, announce, 'openrouter.ai/settings/credits');
              }}
              accessibilityHint="Opens openrouter.ai in your browser; this app has no purchase flow"
            />
          </View>
        </Surface>
      </Section>

      {/* ------------------------------------------------------- history -- */}
      {/* The Activity screen is a root-stack route, not a tab, so nothing in
          the tab bar leads to it. Without an entry point here the whole screen
          — the request lookup and the 30-day rollup — is unreachable except by
          typing the route, which is a dead end in the other direction. */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="HISTORY" />
        <RowGroup>
          <ListRow
            title="Look up a request"
            subtitle="Lookup by gen-id; rollup needs a Management key"
            navigates={Boolean(tier && can(tier, 'generation.detail'))}
            disabled={!tier || !can(tier, 'generation.detail')}
            onPress={() => {
              router.push('/activity');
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

              <View
                style={{
                  height: theme.hairline,
                  backgroundColor: theme.colors.separator,
                  marginVertical: theme.spacing.md,
                }}
              />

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
                  Anyone with an unlocked device — or with malware, a jailbreak, or a compromised
                  backup — can read it. The platform keychain raises the bar against casual
                  extraction. It does not create a boundary, and this app is not sandboxed against
                  an attacker who already owns the phone.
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
            <ListRow
              title="Set a spend limit on your keys"
              external
              inset
              onPress={() => {
                void openExternalOrSay(KEYS_URL, announce, 'openrouter.ai/settings/keys');
              }}
              accessibilityHint="Opens openrouter.ai in your browser"
            />
            <RowDivider inset={0} />
            <ListRow
              title="Review your Management keys"
              external
              inset
              onPress={() => {
                void openExternalOrSay(
                  MANAGEMENT_KEYS_URL,
                  announce,
                  'openrouter.ai/settings/management-keys'
                );
              }}
              accessibilityHint="Opens openrouter.ai in your browser"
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
              Removes the key from this device only. It doesn&apos;t revoke the key at OpenRouter.
            </Text>
            <View ref={disconnectInvokerRef}>
              <Button
                label="Disconnect"
                variant="destructive"
                onPress={() => {
                  void haptics.warning();
                  setDisconnectError(null);
                  setConfirmingDisconnect(true);
                }}
                disabled={!profile}
                block
                style={{ marginTop: theme.spacing.lg }}
                accessibilityHint="Asks for confirmation before removing the stored key"
              />
            </View>
          </Surface>
        </Section>
      ) : null}

      {/* ------------------------------------------------------- privacy -- */}
      {/*
        App Store Review Guideline 5.1.1(v) obliges an app to provide "a
        mechanism to revoke social network credentials and disable data access
        between the app and social network from within the app". This app never
        creates an OpenRouter account, so the "supports account creation →
        must offer account deletion" clause is not what binds it; the
        credential clause is, and it is unconditional. Hence a real wipe —
        and hence copy that states outright what it cannot do.

        The caveat is deliberately *visible before* the confirmation, not only
        inside it. The confirmation is dismissed after one tap, and "revoke the
        key at openrouter.ai" is a standing fact the user needs to read after
        the wipe, not before it.
      */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="PRIVACY" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="bodyStrong">Delete all local data</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
            {profile
              ? 'Removes the stored key, saved settings, and cached account data from this device.'
              : 'Removes saved settings and cached data from this device. Once you connect a key, it will be removed too.'}
          </Text>

          <View
            style={{
              height: theme.hairline,
              backgroundColor: theme.colors.separator,
              marginVertical: theme.spacing.md,
            }}
          />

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
            <ListRow
              title="Revoke the key at openrouter.ai"
              external
              inset
              onPress={() => {
                void openExternalOrSay(KEYS_URL, announce, 'openrouter.ai/settings/keys');
              }}
              accessibilityHint="Opens openrouter.ai in your browser so you can delete the key"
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
                  <Icon
                    name={deleteResult.ok ? 'check' : 'close'}
                    size={13}
                    tone={deleteResult.ok ? 'success' : 'danger'}
                  />
                </View>
                <Text
                  variant="caption"
                  tone={deleteResult.ok ? 'success' : 'danger'}
                  accessibilityRole="alert"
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
                      style={{ marginTop: theme.spacing.xs }}
                    >
                      {error}
                    </Text>
                  ))}
            </Surface>
          ) : null}

          <View ref={deleteInvokerRef}>
            <Button
              label="Delete all local data"
              variant="destructive"
              onPress={() => {
                void haptics.warning();
                setConfirmingDelete(true);
              }}
              block
              style={{ marginTop: theme.spacing.lg }}
              accessibilityHint="Asks for confirmation, then erases the key, app storage, and cached account data from this device"
            />
          </View>
        </Surface>
      </Section>

      {/* --------------------------------------------------------- legal -- */}
      {/*
        App Store Review Guideline 5.1.1(i) requires the privacy policy to be
        available *in the app*, not only on a website. So the policy is a row
        here rather than a URL buried in a listing.

        When no policy host is configured the row does not open a 404: it
        expands to the policy's substance in-app, which satisfies the spirit of
        the guideline and is honest about the gap. A link that 404s on review
        day is a rejection; a stated policy is not.

        The fallback is ONE row ("Privacy & terms — shown in app") for both
        documents. The previous two rows toggled the same panel, so tapping
        "Terms of service" revealed privacy content under a terms label and
        tapping the second row collapsed the first row's panel — and inventing
        separate in-app terms substance to go under the second row is exactly
        the fabricated-legal-text risk `legal.ts` warns against. When a host
        is configured the two rows return as separate external destinations.
      */}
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

          <View
            style={{
              height: theme.hairline,
              backgroundColor: theme.colors.separator,
              marginVertical: theme.spacing.md,
            }}
          />

          {isLegalConfigured ? (
            <>
              <ListRow
                title="Privacy policy"
                external
                inset
                onPress={() => {
                  void openExternalOrSay(
                    PRIVACY_POLICY_URL,
                    announce,
                    PRIVACY_POLICY_URL.replace('https://', '')
                  );
                }}
                accessibilityHint="Opens the full privacy policy in your browser"
              />
              <RowDivider inset={0} />
              <ListRow
                title="Terms of service"
                external
                inset
                onPress={() => {
                  void openExternalOrSay(
                    TERMS_OF_SERVICE_URL,
                    announce,
                    TERMS_OF_SERVICE_URL.replace('https://', '')
                  );
                }}
                accessibilityHint="Opens the full terms of service in your browser"
              />
            </>
          ) : (
            <Disclosure title="Privacy & terms — shown in app">
              <Text variant="bodyStrong" accessibilityRole="header">
                What this app stores
              </Text>
              {buildDataSummary(isEphemeralStorage())
                .split('\n')
                .map((line, idx) => (
                  <View
                    key={idx}
                    style={{
                      flexDirection: 'row',
                      gap: theme.spacing.sm,
                      marginTop: theme.spacing.sm,
                    }}
                  >
                    <View style={{ width: theme.spacing.lg, paddingTop: theme.spacing.xxs }}>
                      <Icon name="check" size={12} tone="tertiary" />
                    </View>
                    <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
                      {line}
                    </Text>
                  </View>
                ))}
              <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
                OpenRouter&apos;s own terms and privacy policy govern your account, your usage and
                your billing.{' '}
                {tier === 'management'
                  ? 'This app reads your balance, usage, activity and analytics, the list of keys on the account, BYOK credential metadata, workspaces and their budgets, the organization member list, and guardrails and their assignments, and can also create, edit and delete API keys, create, enable, disable and delete bring-your-own-key provider credentials, create, edit and delete guardrails, and set or clear a workspace spending cap. It never writes to your usage, your balance or your activity.'
                  : tier === 'regular'
                    ? 'This app reads only your own key usage and limits, the public catalog, and a single generation record you look up by id, including its stored prompt and completion content where OpenRouter stored it (Input & Output Logging on when the request ran). It cannot read your balance or change account settings.'
                    : 'With a Management key, this app can read your balance, usage, activity and analytics, the list of keys on the account, BYOK credential metadata, workspaces and their budgets, organization members, and guardrails and their assignments; with a regular key it reads that key’s usage and limits, the public catalog and endpoints, and a single generation record you look up by id, including its stored prompt and completion content where OpenRouter stored it.'}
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
          />

          <View
            style={{
              height: theme.hairline,
              backgroundColor: theme.colors.separator,
              marginVertical: theme.spacing.md,
            }}
          />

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
              text="The activity rollup and 7/30-day analytics cover completed UTC days and end yesterday. Last 24 hours and 90 days are rolling windows ending now, so today can appear there."
            />
            <FactList
              ok
              text="With a Management key, this app can change four things on your account: create, edit and delete API keys; create, enable, disable and delete bring-your-own-key provider credentials; set or clear a workspace spending cap; and create, edit and delete guardrails, including which keys and members each one governs. Workspaces themselves and their membership are created and edited at openrouter.ai — this app reads them. It never writes to your usage, your balance or your activity — every one of those is read-only here."
            />
          </Disclosure>

          <Button
            label="Open openrouter.ai"
            variant="secondary"
            leading={<Icon name="external" size={14} />}
            onPress={() => {
              void openExternalOrSay('https://openrouter.ai', announce, 'openrouter.ai');
            }}
            block
            style={{ marginTop: theme.spacing.lg }}
            accessibilityHint="Opens openrouter.ai in your browser"
          />
        </Surface>
      </Section>

      {/* ------------------------------------------- destructive sheets -- */}
      {/*
        Both destructive confirmations live in the shared Sheet, not in inline
        panels below the fold: an inline panel deep in a ten-section scroll
        frequently appeared off-screen, with the quieter outline button beside
        it. In a sheet the consequence copy, the filled-danger action and the
        stacked Cancel are guaranteed visible, and the destructive action
        reads stronger than the safe one. While a mutation is in flight the
        sheet is not dismissible — scrim, X and hardware back all hold.
      */}
      <Sheet
        visible={confirmingDisconnect}
        onRequestClose={() => setConfirmingDisconnect(false)}
        dismissible={!disconnecting}
        returnFocus={{ ref: disconnectInvokerRef, label: 'Disconnect' }}
        title="Delete the stored key from this device?"
      >
        <Text variant="caption" tone="secondary">
          {profile?.tier === 'management'
            ? 'This removes the key from this device. Any key on the account can be re-created from openrouter.ai with your account password, so nothing is locked away from you. It does not revoke the key at OpenRouter.'
            : 'This removes the key from this device. You will need to paste the key again to reconnect. It does not revoke the key at OpenRouter.'}
        </Text>
        {disconnectError ? (
          <Text variant="caption" tone="danger" accessibilityRole="alert">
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
        <Text variant="captionStrong">This removes</Text>
        <View>
          <FactList
            ok
            text={
              profile
                ? 'The API key stored on this device — the only copy this app holds.'
                : 'Any stored key on this device.'
            }
          />
          <FactList
            ok
            text={
              isEphemeralStorage()
                ? 'Copies of the key on the clipboard; catalog and logo caches; and your marketplace-visibility choice. On web this also deletes the one-way SHA-256 comparator held in sessionStorage so a reload could clear the clipboard.'
                : 'Copies of the key on the clipboard; catalog and logo caches; and your marketplace-visibility choice.'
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
        </View>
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
 * Reports what the wipe actually removed, in the user's terms rather than in
 * storage-key names. Counts are real, so "3 cached responses" means three
 * queries were dropped — a wipe that quietly removed nothing must not be able
 * to say the same sentence.
 */
function describeWipe(result: ClearAllResult, hadKey: boolean): string {
  // Deliberately says "the key", not "the keychain entry": on the web build
  // there is no keychain and never was, and a message that named one would be
  // false there. Branches on reality (#18): a wipe from the no-key state
  // removed no key, and storage counts are items, not "data".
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
  parts.push(
    'Any clipboard copy of the key, the cached public catalog and cached logos were cleared'
  );
  return `${parts.join('. ')}.`;
}

/**
 * Where the key actually is, read from the vault rather than asserted. On web
 * `expo-secure-store` has no backend and the vault refuses to persist, so the
 * honest answer there is "memory only". One visible line; the full posture
 * sits behind the disclosure under it.
 */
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
      <Icon name="check" size={16} tone="tertiary" />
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

const UNINSTALL_NOTE_SHORT =
  Platform.OS === 'android'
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
  /** First fact after a hairline divider: the divider's marginVertical already
   * supplies the 12pt above the rule, so adding lg below it made 28pt (#16). */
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

/**
 * A bulleted yes/no line. `ok` reads as a check ("this happens"), so the
 * privacy list and the about list can share one implementation — the about
 * list passes `ok={false}` for the capabilities this app does *not* have, and
 * the privacy list passes `ok={false}` for the one thing the wipe cannot do.
 * A check glyph, never a plus: a plus reads as "add", not "granted".
 */
const FactList = React.memo(function FactList({ ok, text }: { ok: boolean; text: string }) {
  const theme = useTheme();
  return (
    <View
      style={{
        flexDirection: 'row',
        gap: theme.spacing.sm,
        marginTop: theme.spacing.md,
      }}
    >
      <View style={{ width: theme.spacing.lg, paddingTop: theme.spacing.xxs }}>
        <Icon name={ok ? 'check' : 'close'} size={13} tone={ok ? 'tertiary' : 'warning'} />
      </View>
      <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
        {text}
      </Text>
    </View>
  );
});

/* ------------------------------------------- extracted sections -- */

/**
 * The ACCOUNT section body. Subscribes locally to the volatile per-probe
 * slices (`lastVerifiedAt`, `error`, `isRevalidating`) so a foreground
 * verify re-renders this card, not the whole ten-section screen (#7).
 */
const AccountSectionContent = React.memo(function AccountSectionContent({
  status,
  hydrated,
  profile,
  grantedCapabilities,
  lockedShort,
}: {
  status: ReturnType<typeof useCredentialStore.getState>['status'];
  hydrated: boolean;
  profile: ReturnType<typeof useCredentialStore.getState>['profile'];
  grantedCapabilities: readonly { capability: Capability; label: string }[];
  lockedShort: readonly string[];
}) {
  const theme = useTheme();
  const lastVerifiedAt = useCredentialStore((s) => s.lastVerifiedAt);
  const storeError = useCredentialStore((s) => s.error);
  const verify = useCredentialStore((s) => s.verify);
  const retryClipboardClear = useCredentialStore((s) => s.retryClipboardClear);
  const [clipboardRetrying, setClipboardRetrying] = useState(false);
  const revalidating = useIsRevalidating();
  const tier: CredentialTier | null = profile?.tier ?? null;
  const verifying = status === 'checking' || revalidating;
  return (
    <>
      {status === 'disconnected' && hydrated && storeError ? (
        <ErrorState
          error={storeError}
          compact
          onRetry={
            storeError.message === 'The copied key could not be cleared from the clipboard.'
              ? () => {
                  setClipboardRetrying(true);
                  void retryClipboardClear().finally(() => setClipboardRetrying(false));
                }
              : undefined
          }
          busy={clipboardRetrying}
        />
      ) : null}
      {status === 'disconnected' && hydrated ? (
        <NoKeyState
          headline={NO_KEY_HEADLINES.disconnected}
          copy="Paste an OpenRouter API key to see usage, and — with a Management key — your balance, activity and analytics."
          primaryAction={
            <Button
              label="Connect a key"
              block
              onPress={() => {
                router.push('/connect');
              }}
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
              onPress={() => router.push('/connect')}
              accessibilityHint="Opens the connect screen"
            />
          }
        />
      ) : null}

      {((status === 'checking' && !profile) || !hydrated) && !storeError ? (
        <>
          <Surface padding={theme.spacing.lg}>
            <SkeletonPulse accessibilityLabel="Loading account" style={{ gap: theme.spacing.md }}>
              <Skeleton width="70%" height={18} />
              <Skeleton width="40%" height={13} />
              <Skeleton width="60%" height={18} style={{ marginTop: theme.spacing.md }} />
              <Skeleton width="85%" height={13} />
              <Skeleton width="65%" height={13} />
              <Skeleton width="100%" height={13} />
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
      ) : null}

      {status === 'checking' && !profile && storeError ? (
        <ErrorState error={storeError} onRetry={() => void verify()} busy={verifying} compact />
      ) : null}

      {profile ? (
        <Surface padding={theme.spacing.lg}>
          <View
            accessible
            accessibilityLabel={`Key label ${profile.label}, ${profile.tier === 'management' ? 'Management key' : 'Regular key'}, ${formatLastUpdated(lastVerifiedAt)}`}
            style={{ flexDirection: 'row', alignItems: 'center' }}
          >
            <Icon name="key" size={20} tone="accent" />
            {/* Logical start margin: in RTL the icon/text gap is the
                  inline-start side, so a physical left margin would leave
                  the icon touching the label with stray space trailing. */}
            <View style={{ flex: 1, marginStart: theme.spacing.md, minWidth: 0 }}>
              <Text variant="mono">{profile.label}</Text>
              <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
                {formatLastUpdated(lastVerifiedAt)}
              </Text>
            </View>
            {/* A tier is a privilege level, not a warning: MANAGEMENT takes
                  the neutral management tone, never warning amber. Amber is
                  reserved for states that need action. */}
            <Chip
              label={profile.tier === 'management' ? 'Management' : 'Regular'}
              tone={profile.tier === 'management' ? 'management' : 'neutral'}
            />
          </View>

          <View
            style={{
              height: theme.hairline,
              backgroundColor: theme.colors.separator,
              marginVertical: theme.spacing.md,
            }}
          />

          {/* No onRetry here on purpose: the Re-verify button below is the
              single busy/disabled retry control, and ErrorState without one
              still carries the remedy and announces message changes. */}
          {storeError ? <ErrorState error={storeError} compact /> : null}
          <View
            accessible
            accessibilityLabel={`${TIER_COPY[profile.tier].title}. ${TIER_COPY[profile.tier].unlocks} ${TIER_COPY[profile.tier].cannot}`}
            style={{ marginTop: theme.spacing.sm }}
          >
            <Text variant="bodyStrong">{TIER_COPY[profile.tier].title}</Text>
            {/* Secondary, not tertiary: for a Management key the unlocks line
                  carries the screen's riskiest fact — it can create, edit and delete every key —
                  and tertiary caption was burying it at reading-floor contrast.
                  Glyphs (#12) distinguish granted from refused at sight. */}
            <View
              style={{ flexDirection: 'row', gap: theme.spacing.sm, marginTop: theme.spacing.xs }}
            >
              <View style={{ width: theme.spacing.lg, paddingTop: theme.spacing.xxs }}>
                <Icon name="check" size={12} tone="tertiary" />
              </View>
              <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
                {TIER_COPY[profile.tier].unlocks}
              </Text>
            </View>
            <View
              style={{ flexDirection: 'row', gap: theme.spacing.sm, marginTop: theme.spacing.xs }}
            >
              <View style={{ width: theme.spacing.lg, paddingTop: theme.spacing.xxs }}>
                <Icon name="close" size={12} tone="warning" />
              </View>
              <Text variant="caption" tone="secondary" style={{ flex: 1 }}>
                {TIER_COPY[profile.tier].cannot}
              </Text>
            </View>
          </View>
          {/* Demoted from the full-width chartreuse primary: an already
                connected key that reads "Updated just now" is not broken, and
                a primary here competed with create/connect actions elsewhere. */}
          <Button
            label="Re-verify key"
            variant="secondary"
            onPress={() => {
              void verify();
            }}
            loading={verifying}
            disabled={verifying}
            style={{ alignSelf: 'flex-start', marginTop: theme.spacing.lg, minWidth: 148 }}
            accessibilityHint="Checks the stored key only — pull to refresh all data"
          />
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xs }}>
            Checks the stored key only — pull to refresh all data.
          </Text>

          {/*
              §7.2's credential section, minus one thing: "add a Management
              key". A regular key unlocks the inference half of the app and
              nothing else, and the only route to the other half was a link to
              openrouter.ai — which is where a key is *created*, not where this
              app's stored key is replaced. `/connect` is the screen that holds
              that flow and the tier warnings, and it already handles the
              connected case ("connecting another key replaces the stored one").
            */}
          {profile.tier === 'regular' ? (
            <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.md }}>
              <Notice
                tone="warning"
                title="Account-wide analytics and key management"
                body="Requires a Management key — account-admin access that can create, edit and delete every key."
              />
              <Button
                label={MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey}
                variant="secondary"
                onPress={() => {
                  router.push({ pathname: '/connect', params: { intent: 'management' } });
                }}
                accessibilityHint="Opens the connect screen to paste an existing Management key"
                style={{ alignSelf: 'flex-start' }}
              />
              <Button
                label={MANAGEMENT_REQUIRED_STATE.actions.createManagementKey}
                variant="secondary"
                onPress={() => {
                  void openExternalOrSay(
                    MANAGEMENT_KEYS_URL,
                    announce,
                    'openrouter.ai/settings/management-keys'
                  );
                }}
                leading={<Icon name="external" size={14} />}
                accessibilityHint="Opens openrouter.ai in your browser to create a new Management key"
                style={{ alignSelf: 'flex-start' }}
              />
              <Disclosure title="Why a Management key is powerful">
                <Text variant="caption" tone="tertiary">
                  It is account-admin access — it can create, edit and delete every key on the
                  account, including the one that would let you recover it — so create it with an
                  expiry and a spend limit.{' '}
                  {isEphemeralStorage()
                    ? 'On this web build it is kept in memory only for this session, exactly like the key above — any script running on this origin could read it.'
                    : "It is kept in this device's keychain exactly like the key above."}{' '}
                  OpenRouter rejects it for inference, and uninstalling does not remove it on iOS.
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

const OrganizationSection = React.memo(function OrganizationSection({ show }: { show: boolean }) {
  const theme = useTheme();
  const canManageWorkspaces = useCan('workspaces');
  const canManageByok = useCan('byok.manage');
  const canReadMembers = useCan('organization.members');
  const canManageGuardrails = useCan('guardrails.manage');
  if (!show) return null;
  return (
    <>
      {/* ---------------------------------------------- organization -- */}
      {show ? (
        <Section gap={theme.spacing.md}>
          <SectionHeader title="ORGANIZATION" />
          <Text variant="caption" tone="secondary">
            All four need a Management key.
          </Text>
          <RowGroup>
            <ListRow
              title="Workspaces and budgets"
              subtitle="Scopes and spending budgets"
              navigates={canManageWorkspaces}
              disabled={!canManageWorkspaces}
              onPress={() => router.push('/workspaces')}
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
              onPress={() => router.push('/byok')}
              accessibilityHint={
                canManageByok
                  ? 'Opens the bring-your-own-key screen, where you can add and remove provider credentials'
                  : 'Requires a Management key'
              }
            />
            <ListRow
              title="Organization members"
              subtitle="Who can access the account"
              navigates={canReadMembers}
              disabled={!canReadMembers}
              onPress={() => router.push('/members')}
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
              onPress={() => router.push('/guardrails')}
              accessibilityHint={
                canManageGuardrails
                  ? "Opens guardrail policies, which can refuse a request before it's charged for policy reasons"
                  : 'Requires a Management key'
              }
            />
          </RowGroup>
        </Section>
      ) : null}
    </>
  );
});

const AttributionSection = React.memo(function AttributionSection({
  visibilityRetryFailed,
}: {
  visibilityRetryFailed: boolean;
}) {
  const theme = useTheme();
  const [
    hiddenFromMarketplace,
    setHiddenFromMarketplace,
    visibilityHydrated,
    visibilitySaveFailed,
  ] = useAppVisibility();
  return (
    <>
      <Section gap={theme.spacing.md}>
        <SectionHeader title="ATTRIBUTION" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="bodyStrong">Sent with API requests</Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
            Sent on API requests — account, public catalog and the connect check; logo loads send
            neither header.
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
              {/* 'not sent' is a real value here, so it gets the same mono
                  treatment as an actual header value instead of masquerading
                  as a caption. */}
              <Text variant="mono" tone="primary">
                {!visibilityHydrated ? 'unknown' : hiddenFromMarketplace ? 'hidden' : 'not sent'}
              </Text>
            </View>
          </View>

          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.md }}>
            For public rankings only — they don&apos;t affect access, charges, or who sees your
            requests.
          </Text>

          <View
            style={{
              height: theme.hairline,
              backgroundColor: theme.colors.separator,
              marginVertical: theme.spacing.md,
            }}
          />

          <ToggleRow
            label="Create new apps unlisted"
            detail={
              visibilityHydrated
                ? 'Read only when a new app is created.'
                : visibilityRetryFailed
                  ? 'Could not read your saved choice — pull to refresh to retry.'
                  : 'Unknown — still reading your saved choice.'
            }
            value={hiddenFromMarketplace}
            disabled={!visibilityHydrated}
            onToggle={setHiddenFromMarketplace}
            inset
          />
          {visibilitySaveFailed ? (
            <Text variant="caption" tone="warning" style={{ marginTop: theme.spacing.xs }}>
              Could not save this choice; it may revert next launch.
            </Text>
          ) : null}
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
      />
      <Button
        label="Refresh account data"
        variant="secondary"
        onPress={onRefresh}
        loading={refreshing}
        disabled={!hasProfile && !checking}
        block
        style={{ marginTop: theme.spacing.md }}
        accessibilityHint={
          hasProfile
            ? 'Re-verifies the key and refetches account data; the public catalog is kept'
            : checking
              ? 'Retries the credential check and refreshes account data'
              : 'Connect a key first'
        }
      />
      {dataNote ? (
        <Text
          variant="caption"
          tone={dataNote.tone}
          accessibilityRole="alert"
          style={{ marginTop: theme.spacing.sm }}
        >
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
 * body does not re-execute on every probe (#7).
 */
const SettingsScreenShell = React.memo(function SettingsScreenShell({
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
    >
      {children}
    </Screen>
  );
});
