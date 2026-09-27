/**
 * Connect — the credential entry flow.
 *
 * Presented modally by the root layout. The whole screen exists to get one
 * thing right: a key is validated against `GET /api/v1/key` *before* it is
 * written anywhere. `useCredentialStore.connect` does that probe, and a failed
 * probe never reaches the vault, so a typo costs a retry and nothing else.
 *
 * The screen is deliberately shaped around the fact that OpenRouter's two
 * credential classes are not a subset relationship. A regular inference key and
 * a Management key can each do things the other cannot, so the choice is
 * explained up front rather than discovered as a 403 three screens later.
 *
 * Paste-a-key is the only path that works in this build. The OAuth PKCE module
 * (`lib/auth/pkce.ts`) is real and tested, but sending the user to
 * `openrouter.ai/auth` needs a callback URL that comes back into the app, and
 * this build has no verified universal-link domain — so the browser sign-in is
 * described and disabled rather than shipped as a button that dead-ends.
 */

import { router } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import { Linking, StyleSheet, TextInput, View } from 'react-native';

import { Icon } from '../components/ui/Icon';
import {
  Button,
  Chip,
  ErrorState,
  ListRow,
  Screen,
  Section,
  SectionHeader,
  Surface,
  Text,
} from '../components/ui';
import { ApiError, toApiError } from '../lib/api/errors';
import { KEYS_URL, MANAGEMENT_KEYS_URL } from '../lib/api/capabilities';
import { isUsableCallbackUrl } from '../lib/auth/pkce';
import { looksLikeOpenRouterKey, type CredentialTier } from '../lib/storage/vault';
import { useCredentialStore } from '../state/credential';
import { haptics, useTheme } from '../theme/ThemeProvider';

/**
 * No universal-link domain is configured for this build, so the PKCE callback
 * has nowhere to land. Set this to an `https` URL whose domain serves
 * `apple-app-site-association` / `assetlinks.json` and the browser sign-in
 * becomes usable; until then `isUsableCallbackUrl` keeps the button disabled.
 */
const CONFIGURED_CALLBACK_URL: string | null = null;

interface TierCopy {
  title: string;
  verdict: string;
  unlocks: string;
  cannot: string;
}

const TIER_COPY: Record<CredentialTier, TierCopy> = {
  regular: {
    title: 'Regular inference key',
    verdict: 'Recommended for almost everyone.',
    unlocks:
      'Runs completions, and reads your own key usage and limits, the model catalog, and the detail of a single generation when you look one up by id.',
    cannot:
      'Cannot read the account balance, the 30-day activity rollup, analytics, or the list of keys on the account. Those are Management-key surfaces.',
  },
  management: {
    title: 'Management key',
    verdict: 'Only if you want account-wide analytics and key management.',
    unlocks:
      'Reads the account balance, the 30-day activity rollup, the full analytics query engine, and lets you create, edit and delete API keys.',
    cannot: 'Cannot run inference — a Management key is rejected by /chat/completions.',
  },
};

export default function ConnectScreen() {
  const theme = useTheme();

  const connect = useCredentialStore((s) => s.connect);
  const clearError = useCredentialStore((s) => s.clearError);
  const status = useCredentialStore((s) => s.status);
  const existing = useCredentialStore((s) => s.profile);

  const [secret, setSecret] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  // Seeded from the store so a key that was already rejected (the app clears
  // the vault and sets `invalid`) explains itself when this screen is reopened.
  const [error, setError] = useState<ApiError | null>(() => useCredentialStore.getState().error);
  const [connectedTier, setConnectedTier] = useState<CredentialTier | null>(null);

  // The pasted secret lives in component state for exactly as long as the form
  // is on screen. Clearing it on the way out means it cannot be captured by a
  // later unmount, a screen recording of state, or a fast-refresh snapshot.
  useEffect(() => () => setSecret(''), []);

  const trimmed = secret.trim();
  const looksValid = trimmed.length === 0 || looksLikeOpenRouterKey(trimmed);
  const canSubmit = trimmed.length > 0 && !busy;

  const onConnect = useCallback(async () => {
    if (!trimmed) {
      setError(
        new ApiError({
          kind: 'bad_request',
          message: 'Paste a key first.',
          remedy: 'Create one at openrouter.ai/settings/keys.',
        })
      );
      return;
    }
    setBusy(true);
    setError(null);
    clearError();
    try {
      // Validates against GET /api/v1/key before persisting; throws ApiError.
      await connect(trimmed);
      void haptics.success();
      setSecret('');
      setRevealed(false);
      setConnectedTier(useCredentialStore.getState().profile?.tier ?? null);
    } catch (err) {
      void haptics.error();
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  }, [clearError, connect, trimmed]);

  const finish = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/settings');
  }, []);

  if (connectedTier) {
    return (
      <Screen testID="connect-success">
        <ResultNotice tier={connectedTier} />
        <Button label="Done" onPress={finish} block accessibilityHint="Closes this screen" />
      </Screen>
    );
  }

  return (
    <Screen testID="connect">
      <Section gap={theme.spacing.sm}>
        <Text variant="title2">Connect an OpenRouter account</Text>
        <Text variant="callout" tone="secondary">
          This app talks to the OpenRouter API with a key you paste in. Nothing is stored on
          OpenRouter&apos;s side by connecting, and the key is never sent anywhere except
          openrouter.ai.
        </Text>
      </Section>

      {status === 'connected' && existing ? (
        <Surface level="sunken" padding={theme.spacing.md}>
          <Text variant="caption" tone="tertiary">
            ALREADY CONNECTED
          </Text>
          <Text variant="callout" style={{ marginTop: 4 }}>
            {existing.label} · {TIER_COPY[existing.tier].title}
          </Text>
          <Text variant="caption" tone="tertiary" style={{ marginTop: 4 }}>
            Connecting another key replaces the stored one.
          </Text>
        </Surface>
      ) : null}

      <Section gap={theme.spacing.sm}>
        <SectionHeader title="WHICH KEY DO YOU HAVE?" />
        <KeyTypeCard tier="regular" copy={TIER_COPY.regular} recommended />
        <KeyTypeCard tier="management" copy={TIER_COPY.management} />
      </Section>

      <Section gap={theme.spacing.md}>
        <SectionHeader title="PASTE A KEY" />
        <View
          style={[
            styles.input,
            {
              backgroundColor: theme.colors.surfaceSunken,
              borderColor: error ? theme.colors.danger : theme.colors.border,
              borderRadius: theme.radius.md,
            },
          ]}
        >
          <TextInput
            value={secret}
            onChangeText={(next) => {
              setSecret(next);
              if (error) setError(null);
            }}
            editable={!busy}
            // The key is a credential: masked by default, and never logged.
            secureTextEntry={!revealed}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            spellCheck={false}
            textContentType="password"
            returnKeyType="go"
            onSubmitEditing={() => {
              if (canSubmit) void onConnect();
            }}
            placeholder="sk-or-v1-…"
            placeholderTextColor={theme.colors.textTertiary}
            accessibilityLabel="OpenRouter API key"
            accessibilityHint="Paste the key you created on openrouter.ai"
            style={[
              styles.inputText,
              {
                color: theme.colors.text,
                fontSize: theme.type.mono.fontSize,
              },
            ]}
          />
        </View>

        <View style={styles.inputFooter}>
          <Text variant="caption" tone="tertiary" style={styles.inputFooterText}>
            {trimmed.length === 0
              ? 'The key is checked against OpenRouter before it is saved.'
              : looksValid
                ? 'Looks like an OpenRouter key. It will be verified before it is stored.'
                : 'This does not look like an OpenRouter key. You can still try — OpenRouter has the final say.'}
          </Text>
          <Button
            label={revealed ? 'Hide' : 'Show'}
            variant="ghost"
            size="sm"
            onPress={() => setRevealed((v) => !v)}
            accessibilityHint="Toggles whether the pasted key is visible on screen"
          />
        </View>

        <Button
          label="Connect"
          onPress={() => {
            void onConnect();
          }}
          loading={busy}
          disabled={!canSubmit}
          block
          size="lg"
          accessibilityHint="Verifies the key with OpenRouter and saves it to this device"
        />

        {error ? (
          <View style={{ marginTop: theme.spacing.lg }}>
            <ErrorState
              error={error}
              compact
              onRetry={error.retryable ? () => void onConnect() : undefined}
            />
            {!error.retryable ? (
              <View style={styles.retryRow}>
                <Button
                  label="Paste a different key"
                  variant="secondary"
                  onPress={() => {
                    setError(null);
                    clearError();
                    setSecret('');
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </Section>

      <Section gap={theme.spacing.md}>
        <SectionHeader title="OPTIONAL: SIGN IN WITH OPENROUTER" />
        <Surface padding={theme.spacing.lg}>
          <Text variant="callout" tone="secondary">
            OpenRouter does offer an OAuth 2.0 sign-in. This app implements it — a PKCE verifier is
            generated and the returned code is exchanged at{' '}
            <Text variant="mono" tone="secondary">
              POST /api/v1/auth/keys
            </Text>{' '}
            for a real inference key.
          </Text>
          <Text variant="callout" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
            It is not offered here because the last step has nowhere to land. The browser has to
            redirect back into the app, which needs a universal link on a domain this build does not
            own and cannot verify. Sending you to the browser now would just open a page and then
            dead-end.
          </Text>
          <Button
            label="Sign in with OpenRouter"
            disabled
            block
            style={{ marginTop: theme.spacing.lg }}
            accessibilityHint="Unavailable in this build: a redirect URL back into the app must be configured by the developer first"
          />
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
            {isUsableCallbackUrl(CONFIGURED_CALLBACK_URL)
              ? 'A callback URL is configured.'
              : 'Developer setup required: register an https universal link with OpenRouter, then set CONFIGURED_CALLBACK_URL in src/app/connect.tsx.'}
          </Text>
        </Surface>
      </Section>

      <Section gap={theme.spacing.xxs}>
        <SectionHeader title="GET A KEY" />
        <Surface bordered={false}>
          <ListRow
            title="Create a regular key"
            subtitle="openrouter.ai/settings/keys"
            onPress={() => {
              void Linking.openURL(KEYS_URL);
            }}
            accessibilityHint="Opens openrouter.ai in your browser"
          />
          <View style={{ height: theme.hairline, backgroundColor: theme.colors.separator }} />
          <ListRow
            title="Create a Management key"
            subtitle="openrouter.ai/settings/management-keys"
            onPress={() => {
              void Linking.openURL(MANAGEMENT_KEYS_URL);
            }}
            accessibilityHint="Opens openrouter.ai in your browser"
          />
        </Surface>
        <Text variant="caption" tone="tertiary">
          A Management key can create and delete every key on the account, including the one you
          would use to recover it. Give it a spend limit and an expiry before you paste it here.
        </Text>
      </Section>
    </Screen>
  );
}

/* ------------------------------------------------------------ fragments -- */

function KeyTypeCard({
  tier,
  copy,
  recommended = false,
}: {
  tier: CredentialTier;
  copy: TierCopy;
  recommended?: boolean;
}) {
  const theme = useTheme();
  return (
    <Surface padding={theme.spacing.lg}>
      <View style={styles.cardHeader}>
        <Icon
          name={tier === 'management' ? 'keys' : 'key'}
          size={20}
          tone={recommended ? 'accent' : 'secondary'}
        />
        <Text variant="bodyStrong" style={{ marginLeft: theme.spacing.sm, flex: 1 }}>
          {copy.title}
        </Text>
        {recommended ? <Chip label="RECOMMENDED" tone="accent" /> : null}
      </View>

      <Text
        variant="caption"
        tone={recommended ? 'accent' : 'secondary'}
        style={{ marginTop: theme.spacing.sm }}
      >
        {copy.verdict}
      </Text>

      <Bullet icon="add" tone="success" text={copy.unlocks} />
      <Bullet icon="close" tone="warning" text={copy.cannot} />
    </Surface>
  );
}

/** A can/cannot line. The glyph carries the meaning, not just colour. */
function Bullet({
  icon,
  tone,
  text,
}: {
  icon: 'add' | 'close';
  tone: 'success' | 'warning';
  text: string;
}) {
  return (
    <View style={styles.bullet}>
      <View style={styles.bulletIcon}>
        <Icon name={icon} size={13} tone={tone} />
      </View>
      <Text variant="caption" tone="secondary" style={styles.bulletText}>
        {text}
      </Text>
    </View>
  );
}

function ResultNotice({ tier }: { tier: CredentialTier }) {
  const theme = useTheme();
  const copy = TIER_COPY[tier];
  return (
    <Surface level="sunken" padding={theme.spacing.xl} style={{ marginTop: theme.spacing.xxl }}>
      <View style={styles.resultIcon}>
        <Icon name="lock" size={26} tone="success" accessibilityLabel="Connected" />
      </View>
      <Text variant="title2" center style={{ marginTop: theme.spacing.lg }}>
        Connected
      </Text>
      <View style={styles.resultChip}>
        <Chip label={copy.title.toUpperCase()} tone="success" />
      </View>
      <Text variant="callout" tone="secondary" center style={{ marginTop: theme.spacing.md }}>
        {copy.unlocks}
      </Text>
      <Text variant="caption" tone="tertiary" center style={{ marginTop: theme.spacing.md }}>
        The key is stored on this device only and is never shown in full again.
      </Text>
    </Surface>
  );
}

const styles = StyleSheet.create({
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 52,
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  inputText: { fontVariant: ['tabular-nums'], paddingVertical: 14 },
  inputFooter: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  inputFooterText: { flex: 1, paddingRight: 8 },
  cardHeader: { flexDirection: 'row', alignItems: 'center' },
  bullet: { flexDirection: 'row', marginTop: 10 },
  bulletIcon: { width: 18, paddingTop: 2 },
  bulletText: { flex: 1 },
  retryRow: { alignItems: 'center' },
  resultIcon: { alignItems: 'center' },
  resultChip: { alignItems: 'center', marginTop: 12 },
});
