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
import { Linking, Platform, View } from 'react-native';

import {
  Button,
  Chip,
  ErrorState,
  ListRow,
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
import { KEYS_URL, MANAGEMENT_KEYS_URL, can, type Capability } from '../../lib/api/capabilities';
import { ApiError } from '../../lib/api/errors';
import { formatLastUpdated } from '../../lib/format/dates';
import { isEphemeralStorage, type CredentialTier } from '../../lib/storage/vault';
import { useCredentialStore } from '../../state/credential';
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

/** The capability set, spelled out so a locked screen is never a surprise. */
const CAPABILITY_ROWS: readonly { capability: Capability; label: string; note: string }[] = [
  { capability: 'key.introspect', label: 'Your key usage and limits', note: 'GET /key' },
  { capability: 'models.catalog', label: 'Model catalog', note: 'GET /models' },
  { capability: 'generation.detail', label: 'One generation, by id', note: 'GET /generation' },
  { capability: 'completions.send', label: 'Run completions', note: 'POST /chat/completions' },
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

  const tier: CredentialTier | null = profile?.tier ?? null;
  const checking = status === 'checking';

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

  return (
    <Screen
      testID="settings"
      onRefresh={() => {
        void refresh();
      }}
      refreshing={checking && Boolean(profile)}
    >
      {/* ------------------------------------------------------- account -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="ACCOUNT" />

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
              loading={checking}
              disabled={checking}
              block
              style={{ marginTop: theme.spacing.lg }}
              accessibilityHint="Re-checks the stored key against OpenRouter"
            />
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

      {/* ----------------------------------------------------------- data -- */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="DATA" />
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
            loading={checking && Boolean(profile)}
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
          <Text variant="bodyStrong">What the OpenRouter API can tell this app</Text>
          <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
            Everything here comes from OpenRouter&apos;s public API. There are no estimates, no
            scraped dashboards, and no invented screens.
          </Text>

          <AboutItem
            ok={false}
            text="There is no endpoint that lists individual requests. This app cannot show a request history — only the 30-day activity rollup a Management key can read, and a single generation when you have its id."
          />
          <AboutItem
            ok={false}
            text="Prompts and completions are stored only when Input & Output Logging was on when the request ran. If it was off, the content is simply not there to read."
          />
          <AboutItem
            ok={false}
            text="Analytics and the activity rollup cover completed UTC days. Today is never included, so the newest bucket is always yesterday."
          />
          <AboutItem
            ok
            text="With a Management key, this app can create, edit and delete API keys. That is the only thing it changes on your account — nothing is ever written to your usage."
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

function AboutItem({ ok, text }: { ok: boolean; text: string }) {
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
  confirmRow: { flexDirection: 'row', gap: 12, marginTop: 8 },
  confirmButton: { flex: 1 },
  aboutItem: { flexDirection: 'row', marginTop: 12 },
  aboutText: { flex: 1 },
  bulletIcon: { width: 18, paddingTop: 2 },
} as const;
