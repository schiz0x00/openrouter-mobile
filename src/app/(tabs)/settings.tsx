/**
 * Settings — account, appearance, data, security, disconnect, about.
 *
 * Two things this screen is for.
 *
 * The first is the account card: the app's central fact is *which kind of key
 * is connected*, and that fact is not a detail — a regular key and a Management
 * key unlock different halves of the product. So the tier is stated plainly,
 * and the exact capability set that follows from it is listed, rather than
 * leaving the user to discover it as a locked screen three tabs away.
 *
 * The second is security, and the rule there is honesty over reassurance. The
 * platform keychain raises the bar against casual extraction; it does not draw
 * a boundary. Uninstalling does not reliably revoke an iOS key. A Management
 * key is full account-admin access. This screen says all of that, because a
 * settings screen that only reassures is worse than one that does not exist.
 */

import { useQueryClient } from '@tanstack/react-query';
import Constants from 'expo-constants';
import { router } from 'expo-router';
import React, { useCallback, useState } from 'react';
import { Linking, Platform, Switch, View } from 'react-native';

import {
  Button,
  Chip,
  ErrorState,
  ListRow,
  Notice,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  Skeleton,
  Surface,
  Text,
  type TextTone,
} from '../../components/ui';
import { Icon } from '../../components/ui/Icon';
import {
  CREDITS_URL,
  KEYS_URL,
  MANAGEMENT_KEYS_URL,
  NOTIFICATIONS_URL,
  PRIVACY_SETTINGS_URL,
  can,
  type Capability,
} from '../../lib/api/capabilities';
import { ATTRIBUTION_HEADERS } from '../../lib/api/client';
import { ApiError } from '../../lib/api/errors';
import { formatLastUpdated } from '../../lib/format/dates';
import {
  AFFILIATION_NOTICE,
  DATA_SUMMARY,
  isLegalConfigured,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
} from '../../lib/legal';
import { clearAllLocalData, type ClearAllResult } from '../../lib/storage/clearAll';
import { isEphemeralStorage, type CredentialTier } from '../../lib/storage/vault';
import { useAppVisibility } from '../../state/appVisibility';
import { useCan, useCredentialStore, useIsRevalidating } from '../../state/credential';
import {
  haptics,
  useTheme,
  useThemePreference,
  type ThemePreference,
} from '../../theme/ThemeProvider';

const APP_VERSION = Constants.expoConfig?.version ?? 'unknown';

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
    unlocks:
      'Reads your own key usage and limits, the model catalog, and the detail of a single generation you look up by id.',
    cannot:
      'Cannot read the account balance, the 30-day activity rollup, analytics, or the list of keys on the account.',
  },
  management: {
    title: 'Management key',
    unlocks:
      'Reads the account balance, the 30-day activity rollup and the analytics query engine, and can create, edit and delete every API key on the account.',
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
 * completions · Unlocked" under a heading about what the API can tell *this
 * app* reads as a promise the app cannot keep. The heading below is therefore
 * about the credential, the row's note says plainly that no screen here calls
 * it, and a closing line repeats the distinction so the table cannot be
 * skimmed into a claim about the product.
 */
const CAPABILITY_ROWS: readonly { capability: Capability; label: string; note: string }[] = [
  { capability: 'key.introspect', label: 'Your key usage and limits', note: 'GET /key' },
  { capability: 'models.catalog', label: 'Model catalog', note: 'GET /models' },
  { capability: 'generation.detail', label: 'One generation, by id', note: 'GET /generation' },
  {
    capability: 'completions.send',
    label: 'Run completions',
    note: 'POST /chat/completions — no screen in this app',
  },
  { capability: 'credits.balance', label: 'Account balance', note: 'GET /credits' },
  { capability: 'activity.rollup', label: '30-day activity rollup', note: 'GET /activity' },
  {
    capability: 'analytics.query',
    label: 'Spend, per model, per key',
    note: 'POST /analytics/query',
  },
  { capability: 'keys.manage', label: 'Create and delete keys', note: '/keys' },
];

const DISCONNECTED_ERROR = new ApiError({
  kind: 'unauthorized',
  message: 'OpenRouter no longer accepts the stored key.',
  remedy: 'Connect a key again to load your account.',
});

export default function SettingsScreen() {
  const theme = useTheme();
  const [preference, setPreference] = useThemePreference();
  const [hiddenFromMarketplace, setHiddenFromMarketplace] = useAppVisibility();
  const queryClient = useQueryClient();

  const status = useCredentialStore((s) => s.status);
  const profile = useCredentialStore((s) => s.profile);
  const lastVerifiedAt = useCredentialStore((s) => s.lastVerifiedAt);
  const storeError = useCredentialStore((s) => s.error);
  const verify = useCredentialStore((s) => s.verify);
  const disconnect = useCredentialStore((s) => s.disconnect);

  const [dataNote, setDataNote] = useState<{ text: string; tone: TextTone } | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [showLegalDetail, setShowLegalDetail] = useState(false);

  // Each of the three account screens is gated on its own capability, so a row
  // is visible but disabled with an explanation rather than hidden. A row that
  // appears and then shows a gate is worse than a row that says why up front.
  const canManageWorkspaces = useCan('workspaces');
  const canManageByok = useCan('byok.manage');
  const canReadMembers = useCan('organization.members');
  const canManageGuardrails = useCan('guardrails.manage');
  const [deleting, setDeleting] = useState(false);
  const [deleteResult, setDeleteResult] = useState<ClearAllResult | null>(null);

  const tier: CredentialTier | null = profile?.tier ?? null;
  const checking = status === 'checking';
  /**
   * A re-verify of an already-connected key deliberately keeps `status` at
   * `'connected'` — moving it to `'checking'` would pull every gated route out
   * of its connected state for the length of a 20-second probe. `isRevalidating`
   * is then the *only* observable that says a probe is running, and nothing
   * read it: "Verify now" and the pull-to-refresh control sat idle through it,
   * so the press looked ignored and invited a second one. The probe is not
   * cancellable, so a spinner is the honest answer here.
   */
  const revalidating = useIsRevalidating();
  const verifying = checking || revalidating;

  /** Re-verifies the credential and drops every cached response in the app. */
  const refresh = useCallback(async () => {
    setDataNote(null);
    try {
      await queryClient.invalidateQueries();
      await verify();
    } finally {
      const after = useCredentialStore.getState();
      if (after.status === 'disconnected') {
        setDataNote({
          text: 'No key connected, so there is nothing to refresh.',
          tone: 'tertiary',
        });
      } else {
        setDataNote(
          after.error
            ? { text: after.error.message, tone: 'danger' }
            : { text: 'Credential re-verified and cached data invalidated.', tone: 'success' }
        );
      }
    }
  }, [queryClient, verify]);

  const onDisconnect = useCallback(async () => {
    setDisconnecting(true);
    try {
      await disconnect();
      void queryClient.clear();
      void haptics.warning();
      setConfirmingDisconnect(false);
      router.replace('/connect');
    } finally {
      setDisconnecting(false);
    }
  }, [disconnect, queryClient]);

  /**
   * The compliance wipe. Three surfaces, one action, and no silent partial
   * failure: `clearAllLocalData` reports what it could not remove, and that
   * report is shown rather than smoothed over.
   *
   * Deliberately does not navigate. Disconnecting flips the account card at
   * the top of this same screen to "No key connected", which is clearer
   * feedback than a redirect, and it leaves the result note readable.
   */
  const onDeleteAll = useCallback(async () => {
    setDeleting(true);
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
      if (result.ok) {
        setConfirmingDelete(false);
        void haptics.success();
      } else {
        void haptics.warning();
      }
    } finally {
      setDeleting(false);
    }
  }, [queryClient, setPreference, setHiddenFromMarketplace]);

  return (
    <Screen
      testID="settings"
      onRefresh={() => {
        void refresh();
      }}
      refreshing={verifying && Boolean(profile)}
    >
      {/* ------------------------------------------------------- account -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="ACCOUNT" />

        {status !== 'disconnected' && status !== 'invalid' ? (
          <Surface padding={theme.spacing.lg}>
            <Text variant="captionStrong" tone="tertiary">
              ORGANIZATION
            </Text>
            <Text variant="caption" tone="secondary" style={{ marginTop: 4 }}>
              Account administration. All four need a Management key.
            </Text>
            <View
              style={[styles.rule, { backgroundColor: theme.colors.separator, marginVertical: 8 }]}
            />
            <ListRow
              title="Workspaces and budgets"
              subtitle="Which scope a key spends in, and what each one may spend"
              navigates={canManageWorkspaces}
              disabled={!canManageWorkspaces}
              onPress={() => router.push('/workspaces')}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens the workspaces screen, where you can read and set a per-workspace spending cap"
            />
            <ListRow
              title="Bring-your-own-key"
              subtitle="Upstream provider credentials OpenRouter spends for you"
              navigates={canManageByok}
              disabled={!canManageByok}
              onPress={() => router.push('/byok')}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens the bring-your-own-key screen, where you can add and remove provider credentials"
            />
            <ListRow
              title="Organization members"
              subtitle="Who has access to the account"
              navigates={canReadMembers}
              disabled={!canReadMembers}
              onPress={() => router.push('/members')}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens the list of members on the organization that owns this key"
            />
            <ListRow
              title="Guardrails"
              subtitle="Policy: which models, providers and regions keys may reach"
              navigates={canManageGuardrails}
              disabled={!canManageGuardrails}
              onPress={() => router.push('/guardrails')}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens the guardrail policies, which are the only controls that can refuse a request rather than charge for it"
            />
          </Surface>
        ) : null}

        {status === 'disconnected' ? (
          <Surface padding={theme.spacing.lg}>
            <Text variant="headline">No key connected</Text>
            <Text variant="callout" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
              Paste an OpenRouter API key to see usage, and — with a Management key — your balance,
              activity and analytics.
            </Text>
            <Button
              label="Connect a key"
              onPress={() => {
                router.push('/connect');
              }}
              block
              style={{ marginTop: theme.spacing.lg }}
              accessibilityHint="Opens the connect screen"
            />
          </Surface>
        ) : null}

        {status === 'invalid' ? (
          <View>
            <ErrorState error={storeError ?? DISCONNECTED_ERROR} compact />
            <Button
              label="Connect a different key"
              onPress={() => {
                router.push('/connect');
              }}
              block
              accessibilityHint="Opens the connect screen"
            />
          </View>
        ) : null}

        {status === 'checking' && !profile ? (
          <Surface padding={theme.spacing.lg}>
            <Skeleton width={180} height={15} />
            <Skeleton width="70%" height={11} style={{ marginTop: 12 }} />
            <Skeleton width="55%" height={11} style={{ marginTop: 8 }} />
          </Surface>
        ) : null}

        {profile ? (
          <Surface padding={theme.spacing.lg}>
            <View style={styles.identity}>
              <Icon name="key" size={20} tone="accent" />
              <View style={styles.identityText}>
                <Text
                  variant="mono"
                  numberOfLines={1}
                  accessibilityLabel={`Key label ${profile.label}`}
                >
                  {profile.label}
                </Text>
                <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
                  {formatLastUpdated(lastVerifiedAt)}
                </Text>
              </View>
              <Chip
                label={profile.tier === 'management' ? 'MANAGEMENT' : 'REGULAR'}
                tone={profile.tier === 'management' ? 'warning' : 'accent'}
              />
            </View>

            <View style={[styles.rule, { backgroundColor: theme.colors.separator }]} />

            <Text variant="bodyStrong">{TIER_COPY[profile.tier].title}</Text>
            <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
              {TIER_COPY[profile.tier].unlocks}
            </Text>
            <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xs }}>
              {TIER_COPY[profile.tier].cannot}
            </Text>

            <Button
              label="Verify now"
              onPress={() => {
                void verify();
              }}
              loading={verifying}
              disabled={verifying}
              block
              style={{ marginTop: theme.spacing.lg }}
              accessibilityHint="Re-checks the stored key against OpenRouter"
            />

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
              <View style={{ marginTop: theme.spacing.lg }}>
                <Notice
                  tone="warning"
                  title="Account-wide analytics and key management"
                  body="Those surfaces need a Management key. It is account-admin access — it can create, edit and delete every key on the account, including the one that would let you recover it — so create it with an expiry and a spend limit. It is kept in this device's keychain exactly like the key above, OpenRouter rejects it for inference, and uninstalling does not remove it on iOS."
                />
                <Button
                  label="Add a Management key"
                  variant="secondary"
                  onPress={() => {
                    router.push('/connect');
                  }}
                  block
                  style={{ marginTop: theme.spacing.md }}
                  accessibilityHint="Opens the connect screen, which explains both key types and warns what a Management key can do"
                />
              </View>
            ) : null}
          </Surface>
        ) : null}

        {tier ? (
          <Surface bordered={false}>
            {CAPABILITY_ROWS.map((row, i) => {
              const allowed = can(tier, row.capability);
              return (
                <View key={row.capability}>
                  {i > 0 ? (
                    <View
                      style={{ height: theme.hairline, backgroundColor: theme.colors.separator }}
                    />
                  ) : null}
                  <ListRow
                    title={row.label}
                    subtitle={row.note}
                    value={allowed ? 'Unlocked' : 'Locked'}
                    valueTone={allowed ? 'success' : 'tertiary'}
                    leading={
                      <Icon
                        name={allowed ? 'add' : 'close'}
                        size={16}
                        tone={allowed ? 'success' : 'tertiary'}
                      />
                    }
                  />
                </View>
              );
            })}
          </Surface>
        ) : null}
      </Section>

      {/* ---------------------------------------------------- appearance -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="APPEARANCE" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="body">Theme</Text>
          <Segmented
            options={THEME_OPTIONS}
            value={preference}
            onChange={setPreference}
            style={{ marginTop: theme.spacing.md }}
            accessibilityLabel="Theme preference"
          />
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
            {preference === 'system'
              ? `Following the system. Currently ${theme.name === 'dark' ? 'dark' : 'light'}.`
              : `Always ${preference}.`}{' '}
            Changes apply immediately and are remembered on this device.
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
        from the wire.
      */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="ATTRIBUTION" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="body">Sent with every request</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
            OpenRouter uses these two headers to attribute requests to this app in the public
            rankings. They are cosmetic and client-controlled: they never affect what your key may
            read, what you are charged, or who sees the request.
          </Text>

          <View style={{ marginTop: theme.spacing.md }}>
            {Object.entries(ATTRIBUTION_HEADERS).map(([header, value]) => (
              <ListRow
                key={header}
                title={header}
                subtitle={value}
                style={{ paddingHorizontal: 0, paddingVertical: 0, minHeight: 40 }}
              />
            ))}
            <ListRow
              title="X-OpenRouter-App-Visibility"
              subtitle={hiddenFromMarketplace ? 'hidden' : 'not sent'}
              style={{ paddingHorizontal: 0, paddingVertical: 0, minHeight: 40 }}
            />
          </View>

          <View style={[styles.rule, { backgroundColor: theme.colors.separator }]} />

          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text variant="bodyStrong">Create new apps unlisted</Text>
              <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
                Sends X-OpenRouter-App-Visibility: hidden, which OpenRouter reads only on the
                request that creates a brand-new app. It cannot un-hide an app that already exists —
                your app was likely created with your first request — and it changes nothing about
                attribution or your own analytics.
              </Text>
            </View>
            <Switch
              value={hiddenFromMarketplace}
              onValueChange={setHiddenFromMarketplace}
              accessibilityLabel="Create new apps unlisted"
              accessibilityHint="Sends the hidden app-visibility header on requests that create a new app"
              trackColor={{ false: theme.colors.track, true: theme.colors.accent }}
              thumbColor={theme.colors.surfaceElevated}
              ios_backgroundColor={theme.colors.track}
            />
          </View>
        </Surface>
      </Section>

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
          <ListRow
            title="Last verified"
            value={formatLastUpdated(lastVerifiedAt)}
            valueTone="secondary"
            style={{ paddingHorizontal: 0, paddingVertical: 0, minHeight: 44 }}
          />
          <Button
            label="Refresh account data"
            variant="secondary"
            onPress={() => {
              void refresh();
            }}
            loading={verifying && Boolean(profile)}
            disabled={!profile}
            block
            style={{ marginTop: theme.spacing.md }}
            accessibilityHint="Re-verifies the key and refetches every screen's data"
          />
          {dataNote ? (
            <Text variant="caption" tone={dataNote.tone} style={{ marginTop: theme.spacing.sm }}>
              {dataNote.text}
            </Text>
          ) : (
            <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
              OpenRouter usage figures move continuously. Anything on screen is a snapshot, not a
              live total.
            </Text>
          )}
        </Surface>

        <Surface padding={theme.spacing.lg}>
          <Text variant="body">What OpenRouter keeps</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
            Prompts and responses go to OpenRouter and to the model provider your request is routed
            to. OpenRouter keeps their content only when Input &amp; Output Logging was on for that
            request — it is off by default, and a request that ran with it off left nothing to read
            and nothing to backfill. Individual providers keep their own retention and training
            policies, and some train on what they receive: that is between you and the provider, and
            this app can neither see it nor change it.
          </Text>

          <View
            style={[styles.rule, { backgroundColor: theme.colors.separator, marginVertical: 12 }]}
          />

          <Text variant="captionStrong" tone="tertiary">
            Managed on the web, not by this app
          </Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: 4 }}>
            The API has no route for these preferences, so this app can neither read nor change
            them. Each row opens openrouter.ai in your browser.
          </Text>
          <View style={{ marginTop: theme.spacing.sm }}>
            <ListRow
              title="Prompt logging and privacy"
              subtitle="openrouter.ai/settings/privacy"
              navigates
              onPress={() => {
                void Linking.openURL(PRIVACY_SETTINGS_URL);
              }}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens openrouter.ai in your browser, where logging and privacy are managed"
            />
            <ListRow
              title="Notifications"
              subtitle="openrouter.ai/settings/notifications"
              navigates
              onPress={() => {
                void Linking.openURL(NOTIFICATIONS_URL);
              }}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens openrouter.ai in your browser, where credit and key alerts are configured"
            />
            <ListRow
              title="Credits and billing"
              subtitle="openrouter.ai/settings/credits"
              navigates
              onPress={() => {
                void Linking.openURL(CREDITS_URL);
              }}
              style={{ paddingHorizontal: 0 }}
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
        <Surface padding={theme.spacing.lg}>
          <ListRow
            leading={<Icon name="activity" size={18} tone="accent" />}
            title="Look up a request"
            subtitle="By gen- id, plus the 30-day activity rollup"
            navigates
            onPress={() => {
              router.push('/activity');
            }}
            style={{ paddingHorizontal: 0 }}
            accessibilityHint="Opens the request lookup and the 30-day activity rollup"
          />
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
            OpenRouter has no endpoint that lists individual requests, so a per-request view needs
            the id itself. The 30-day rollup is an aggregate, not a log.
          </Text>
        </Surface>
      </Section>

      {/* ------------------------------------------------------- security -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="SECURITY" />
        <Surface padding={theme.spacing.lg}>
          <StorageFacts />

          <View style={[styles.rule, { backgroundColor: theme.colors.separator }]} />

          <SecurityFact
            title="The key is on this device"
            body="Anyone with an unlocked device — or with malware, a jailbreak, or a compromised backup — can read it. The platform keychain raises the bar against casual extraction. It does not create a boundary, and this app is not sandboxed against an attacker who already owns the phone."
          />
          <SecurityFact title="Uninstalling is not a revoke" body={UNINSTALL_NOTE} />
          <SecurityFact
            title="A Management key is account-admin access"
            body="It can create, edit and delete every API key on the account, including the one you would use to recover it. Treat it like a password for the whole account, and give it a spend limit and an expiry."
          />
        </Surface>

        <Surface level="sunken" padding={theme.spacing.lg}>
          <View style={styles.recommendHeader}>
            <Icon name="warning" size={18} tone="warning" />
            <Text variant="bodyStrong" style={{ marginLeft: theme.spacing.sm, flex: 1 }}>
              Before you rely on this key
            </Text>
          </View>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
            OpenRouter keys are unlimited by default and do not expire on their own. A spend cap
            with a reset interval is the one control that limits the damage a leaked key can do.
          </Text>
          <View style={{ marginTop: theme.spacing.md }}>
            <ListRow
              title="Set a spend limit on your keys"
              subtitle="openrouter.ai/settings/keys"
              navigates
              onPress={() => {
                void Linking.openURL(KEYS_URL);
              }}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens openrouter.ai in your browser"
            />
            <ListRow
              title="Review your Management keys"
              subtitle="openrouter.ai/settings/management-keys"
              navigates
              onPress={() => {
                void Linking.openURL(MANAGEMENT_KEYS_URL);
              }}
              style={{ paddingHorizontal: 0 }}
              accessibilityHint="Opens openrouter.ai in your browser"
            />
          </View>
        </Surface>
      </Section>

      {/* ----------------------------------------------------- disconnect -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="DISCONNECT" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="callout" tone="secondary">
            Removes the key from this device&apos;s keychain. It does not revoke the key at
            OpenRouter — if you want it dead, delete it on openrouter.ai.
          </Text>

          {confirmingDisconnect ? (
            <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.sm }}>
              <Text variant="bodyStrong" tone="danger">
                Delete the stored key from this device?
              </Text>
              <Text variant="caption" tone="tertiary">
                {profile?.tier === 'management'
                  ? 'Any key on the account can be re-created from openrouter.ai with your account password, so nothing is locked away from you.'
                  : 'You will need to paste the key again to reconnect.'}
              </Text>
              <View style={styles.confirmRow}>
                <Button
                  label="Cancel"
                  variant="secondary"
                  onPress={() => setConfirmingDisconnect(false)}
                  style={styles.confirmButton}
                />
                <Button
                  label="Disconnect"
                  variant="destructive"
                  onPress={() => {
                    void onDisconnect();
                  }}
                  loading={disconnecting}
                  style={styles.confirmButton}
                />
              </View>
            </View>
          ) : (
            <Button
              label="Disconnect"
              variant="destructive"
              onPress={() => {
                void haptics.warning();
                setConfirmingDisconnect(true);
              }}
              disabled={!profile}
              block
              style={{ marginTop: theme.spacing.lg }}
              accessibilityHint="Asks for confirmation before removing the stored key"
            />
          )}
        </Surface>
      </Section>

      {/* ------------------------------------------------------- privacy -- */}
      {/*
        App Store Review Guideline 5.1.1(v) obliges an app to provide "a
        mechanism to revoke social network credentials and disable data access
        between the app and social network from within the app". This app never
        creates an OpenRouter account, so the "supports account creation →
        must offer account deletion" clause is not what binds it; the
        credential clause is, and it is unconditional. Hence a real wipe —
        and hence copy that states outright what it cannot do.

        The caveat is deliberately *not* inside the confirmation panel. The
        panel is dismissed after one tap, and "revoke the key at openrouter.ai"
        is a standing fact the user needs to read after the wipe, not before
        it.
      */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="PRIVACY" />
        <Surface padding={theme.spacing.lg}>
          <View style={styles.recommendHeader}>
            <Icon name="delete" size={18} tone="danger" />
            <Text variant="bodyStrong" style={{ marginLeft: theme.spacing.sm, flex: 1 }}>
              Delete all local data
            </Text>
          </View>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
            Removes every trace of your OpenRouter account from this device: the stored key, the
            settings saved beside it, and the account data this app keeps in memory. It works
            whether or not a key is connected.
          </Text>

          <View style={[styles.rule, { backgroundColor: theme.colors.separator }]} />

          <Text variant="captionStrong" tone="danger">
            What this cannot delete
          </Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: 4 }}>
            Your OpenRouter account, and the API key itself. The key stays on your account and stays
            usable by anything else holding it until you delete it at openrouter.ai. This app can
            remove the copy on this device; only you can revoke the key.
          </Text>
          <ListRow
            title="Revoke the key at openrouter.ai"
            subtitle="openrouter.ai/settings/keys"
            navigates
            onPress={() => {
              void Linking.openURL(KEYS_URL);
            }}
            style={{ paddingHorizontal: 0 }}
            accessibilityHint="Opens openrouter.ai in your browser so you can delete the key"
          />

          {deleteResult ? (
            <Surface
              level="sunken"
              padding={theme.spacing.md}
              style={{ marginTop: theme.spacing.md }}
            >
              <Text variant="caption" tone={deleteResult.ok ? 'success' : 'danger'}>
                {deleteResult.ok
                  ? `Deleted. ${describeWipe(deleteResult)} No key is connected.`
                  : `Could not delete everything. ${
                      deleteResult.keychainCleared
                        ? 'The API key has been removed from this device and no key is connected.'
                        : 'The key may still be on this device.'
                    } ${deleteResult.errors.join(' ')}`}
              </Text>
            </Surface>
          ) : null}

          {confirmingDelete ? (
            <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.sm }}>
              <Text variant="bodyStrong" tone="danger">
                Delete all local data on this device?
              </Text>
              <Text variant="caption" tone="tertiary">
                This cannot be undone. You will need to paste a key again to reconnect.
              </Text>

              <Text variant="captionStrong" style={{ marginTop: theme.spacing.sm }}>
                This removes
              </Text>
              <FactList
                ok
                text="The API key from this device's keychain — the only copy this app holds."
              />
              <FactList ok text="The saved key label, key type and account id from app storage." />
              <FactList
                ok
                text="Every cached response in memory: your balance, the 30-day activity rollup, analytics, and the list of keys on the account."
              />
              <FactList ok text="Your theme preference, which resets to System." />
              <FactList
                ok={false}
                text="Not your OpenRouter account, and not the key itself — both live at openrouter.ai. Revoke the key there if you want it dead."
              />

              <View style={styles.confirmRow}>
                <Button
                  label="Cancel"
                  variant="secondary"
                  onPress={() => setConfirmingDelete(false)}
                  style={styles.confirmButton}
                />
                <Button
                  label="Delete everything"
                  variant="destructive"
                  onPress={() => {
                    void onDeleteAll();
                  }}
                  loading={deleting}
                  style={styles.confirmButton}
                  accessibilityHint="Erases the key, app storage, and cached account data from this device"
                />
              </View>
            </View>
          ) : (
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
          )}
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
      */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="LEGAL" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="caption" tone="secondary">
            {AFFILIATION_NOTICE}
          </Text>

          <View style={[styles.rule, { backgroundColor: theme.colors.separator }]} />

          <ListRow
            title="Privacy policy"
            subtitle={
              isLegalConfigured ? PRIVACY_POLICY_URL : 'Shown below — no policy host configured yet'
            }
            navigates={isLegalConfigured}
            onPress={
              isLegalConfigured
                ? () => {
                    void Linking.openURL(PRIVACY_POLICY_URL);
                  }
                : () => setShowLegalDetail((v) => !v)
            }
            style={{ paddingHorizontal: 0 }}
            accessibilityHint={
              isLegalConfigured
                ? 'Opens the full privacy policy in your browser'
                : 'Shows what this app stores and where, without leaving the app'
            }
          />
          <ListRow
            title="Terms of service"
            subtitle={
              isLegalConfigured
                ? TERMS_OF_SERVICE_URL
                : 'Shown below — no policy host configured yet'
            }
            navigates={isLegalConfigured}
            onPress={
              isLegalConfigured
                ? () => {
                    void Linking.openURL(TERMS_OF_SERVICE_URL);
                  }
                : () => setShowLegalDetail((v) => !v)
            }
            style={{ paddingHorizontal: 0 }}
            accessibilityHint={
              isLegalConfigured
                ? 'Opens the full terms of service in your browser'
                : 'Shows the terms without leaving the app'
            }
          />

          {showLegalDetail ? (
            <View style={{ marginTop: theme.spacing.md }}>
              <Text variant="bodyStrong">What this app stores</Text>
              {DATA_SUMMARY.split('\n').map((line, i) => (
                <View key={i} style={styles.bulletRow}>
                  <View style={styles.bulletIcon}>
                    <Icon name="check" size={12} tone="tertiary" />
                  </View>
                  <Text variant="caption" tone="secondary" style={styles.bulletText}>
                    {line}
                  </Text>
                </View>
              ))}
              <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
                OpenRouter&apos;s own terms and privacy policy govern your account, your usage and
                your billing. This app is a read-only client over OpenRouter&apos;s public API and
                does not mediate any of that.
              </Text>
            </View>
          ) : null}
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
            style={{ paddingHorizontal: 0, paddingVertical: 0, minHeight: 44 }}
          />
          <View
            style={[styles.rule, { backgroundColor: theme.colors.separator, marginVertical: 12 }]}
          />
          <Text variant="bodyStrong">What your key can do on OpenRouter&apos;s API</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
            This table describes the credential you connected, not the screens in this app. Two rows
            are properties of the key alone: it can run completions, which this app has no screen
            for, and OpenRouter may add capabilities this build does not know about. Everything the
            app does show comes from OpenRouter&apos;s public API — no estimates, no scraped
            dashboards, no invented screens.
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
            text="Analytics and the activity rollup cover completed UTC days. Today is never included, so the newest bucket is always yesterday."
          />
          <FactList
            ok
            text="With a Management key, this app can change four things on your account: create, edit and delete API keys; add, disable and delete bring-your-own-key provider credentials; set or clear a workspace spending cap; and create, edit and delete guardrails, including which keys and members each one governs. Workspaces themselves and their membership are created and edited at openrouter.ai — this app reads them. It never writes to your usage, your balance or your activity — every one of those is read-only here."
          />

          <Button
            label="Open openrouter.ai"
            variant="secondary"
            onPress={() => {
              void Linking.openURL('https://openrouter.ai');
            }}
            block
            style={{ marginTop: theme.spacing.lg }}
            accessibilityHint="Opens openrouter.ai in your browser"
          />
        </Surface>
      </Section>
    </Screen>
  );
}

/* ------------------------------------------------------------ fragments -- */

/**
 * Reports what the wipe actually removed, in the user's terms rather than in
 * storage-key names. Counts are real, so "3 cached responses" means three
 * queries were dropped — a wipe that quietly removed nothing must not be able
 * to say the same sentence.
 */
function describeWipe(result: ClearAllResult): string {
  // Deliberately says "the key", not "the keychain entry": on the web build
  // there is no keychain and never was, and a message that named one would be
  // false there.
  const stored = result.storageKeysRemoved.length;
  const parts = [
    `The key and ${stored} stored app ${stored === 1 ? 'setting' : 'settings'} removed`,
    `${result.queriesDiscarded} cached ${
      result.queriesDiscarded === 1 ? 'response' : 'responses'
    } cleared from memory`,
  ];
  if (result.mutationsDiscarded > 0) {
    parts.push(`${result.mutationsDiscarded} pending request discarded`);
  }
  return `${parts.join('. ')}.`;
}

/**
 * Where the key actually is, read from the vault rather than asserted. On web
 * `expo-secure-store` has no backend and the vault refuses to persist, so the
 * honest answer there is "memory only".
 */
function StorageFacts() {
  const theme = useTheme();
  const ephemeral = isEphemeralStorage();
  const storeName = Platform.select({
    ios: 'iOS Keychain',
    android: 'Android Keystore',
    default: 'the platform keychain',
  });

  return (
    <>
      <View style={styles.recommendHeader}>
        <Icon name="lock" size={18} tone="accent" />
        <Text variant="bodyStrong" style={{ marginLeft: theme.spacing.sm, flex: 1 }}>
          Where this key is stored
        </Text>
      </View>
      <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
        {ephemeral
          ? 'Memory only, for this browsing session. The web build has no secure store, and the app will not fall back to localStorage — anything running on the origin could read it. Closing the tab forgets the key.'
          : `${storeName} on this device, and nowhere else. The app holds it in memory only for the life of the process; it is never written to app storage, a log line, or a URL.`}
      </Text>
    </>
  );
}

const UNINSTALL_NOTE =
  Platform.OS === 'ios'
    ? 'On iOS the Keychain survives reinstalling this app under the same bundle id, so deleting the app does not reliably remove the key. To be certain it is gone, revoke it on openrouter.ai.'
    : Platform.OS === 'android'
      ? 'On Android, uninstalling this app removes the Keystore entry with it. Revoking the key on openrouter.ai is still the only way to be certain.'
      : 'Revoking the key on openrouter.ai is the only way to be certain it is gone.';

function SecurityFact({ title, body }: { title: string; body: string }) {
  const theme = useTheme();
  return (
    <View style={{ marginTop: theme.spacing.lg }}>
      <Text variant="captionStrong">{title}</Text>
      <Text variant="caption" tone="tertiary" style={{ marginTop: 4 }}>
        {body}
      </Text>
    </View>
  );
}

/**
 * A bulleted yes/no line. `ok` reads as a check ("this happens"), so the
 * privacy list and the about list can share one implementation — the about
 * list passes `ok={false}` for the capabilities this app does *not* have, and
 * the privacy list passes `ok={false}` for the one thing the wipe cannot do.
 */
function FactList({ ok, text }: { ok: boolean; text: string }) {
  return (
    <View style={styles.aboutItem}>
      <View style={styles.bulletIcon}>
        <Icon name={ok ? 'add' : 'close'} size={13} tone={ok ? 'success' : 'warning'} />
      </View>
      <Text variant="caption" tone="secondary" style={styles.aboutText}>
        {text}
      </Text>
    </View>
  );
}

const styles = {
  identity: { flexDirection: 'row', alignItems: 'center' },
  identityText: { flex: 1, marginLeft: 12, minWidth: 0 },
  rule: { height: 0.5, marginVertical: 16 },
  recommendHeader: { flexDirection: 'row', alignItems: 'center' },
  // The switch sits at the trailing edge of a full-width row, and the copy is
  // inset from it rather than running underneath: a thumb mid-drag overlapping
  // the sentence it is explaining is the one thing a settings toggle must not
  // do.
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  toggleText: { flex: 1 },
  confirmRow: { flexDirection: 'row', gap: 12, marginTop: 8 },
  confirmButton: { flex: 1 },
  aboutItem: { flexDirection: 'row', marginTop: 12 },
  aboutText: { flex: 1 },
  bulletIcon: { width: 18, paddingTop: 2 },
  bulletRow: { flexDirection: 'row', gap: 8, marginTop: 6 },
  bulletText: { flex: 1 },
} as const;
