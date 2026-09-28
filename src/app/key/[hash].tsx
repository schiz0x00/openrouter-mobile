/**
 * One API key: its current state, its edit form, and its deletion.
 *
 * Two constraints shape this screen more than any other:
 *
 *   1. **The cap field must be honest.** An empty spend-cap field means "no
 *      limit", never "$0". OpenRouter treats `limit: null` as unlimited, and a
 *      screen that quietly sent `0` would look like it capped the key while
 *      actually presenting a value the user never chose. The form therefore has
 *      an explicit No limit / Cap it choice, and $0 is rejected rather than
 *      silently reinterpreted.
 *
 *   2. **Deletion is permanent and it is remote.** `DELETE /api/v1/keys/{hash}`
 *      has no undo, and every client holding the secret starts failing with 401
 *      on its next request. The confirmation says that in plain words before the
 *      request is made, and says something stronger when the key being deleted
 *      is the one this app is currently connected with — because that deletes
 *      the app's own ability to load anything.
 *
 * Data comes from `useApiKeys`, not a per-hash fetch: the list is the same cache
 * entry the keys tab fills, so this screen is one navigation away from data the
 * app has already loaded, and an edit is visible here the moment it saves.
 *
 * Only the fields `PATCH /api/v1/keys/{hash}` accepts are editable here. The
 * update route is narrower than the create route — it has no `expires_at`,
 * `workspace_id` or `external`, and answers `400` to a body carrying one — so
 * the form is typed to the update body and cannot grow an unsavable control.
 */

import { useQueryClient } from '@tanstack/react-query';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { Icon } from '../../components/ui/Icon';
import {
  Button,
  Chip,
  EmptyState,
  ErrorState,
  GatedState,
  IconButton,
  ListRow,
  ProgressMeter,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  SkeletonList,
  Surface,
  Text,
} from '../../components/ui';
import { useApiKeys, useDeleteApiKey, useUpdateApiKey } from '../../hooks/queries';
import { summarizeKeyUsage } from '../../lib/analytics/summary';
import { KEYS_URL, MANAGEMENT_KEYS_URL } from '../../lib/api/capabilities';
import type { ApiError } from '../../lib/api/errors';
import type { ApiKey, LimitReset } from '../../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../../lib/format/dates';
import { formatMoney, formatPercent, parseAmountInput } from '../../lib/format/numbers';
import type { CredentialProfile } from '../../lib/storage/vault';
import { useCan, useCredentialStore, useCredentialTier } from '../../state/credential';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import type { Theme } from '../../theme/tokens';

/* --------------------------------------------------------------- helpers -- */

const RESET_OPTIONS = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'never', label: 'Never' },
] as const;

type ResetChoice = (typeof RESET_OPTIONS)[number]['value'];

const RESET_TO_API: Record<ResetChoice, 'daily' | 'weekly' | 'monthly' | null> = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
  never: null,
};

/**
 * Narrows the *read* side of `limit_reset` to the choices the form offers.
 *
 * The wire type is an open string, so a cadence the app does not know about
 * ("yearly") must not be silently rendered as "Never" — that asserts a limit
 * policy the server never set. It maps to `never` for the *selector* and is
 * surfaced verbatim beside it as a read-only chip.
 */
function asResetChoice(value: LimitReset): ResetChoice {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? value : 'never';
}

/** The reported cadence, when it is one the selector cannot express. */
function unlistedReset(value: LimitReset): string | null {
  if (value === null || value === undefined || value === '') return null;
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? null : value;
}

function displayName(key: ApiKey): string {
  return key.name?.trim() || key.label || 'Unnamed key';
}

/**
 * 0..1 of the cap consumed, or `null` for an uncapped key.
 *
 * The fields are picked explicitly rather than passing `key` wholesale:
 * `summarizeKeyUsage` was written against `GET /api/v1/key`, whose booleans are
 * `boolean | null`, while `ApiKey` is looser still.
 */
function capUsed(key: ApiKey): number | null {
  return summarizeKeyUsage({
    usage: key.usage,
    limit: key.limit,
    limit_remaining: key.limit_remaining,
  }).limitUsed;
}

function meterTone(used: number | null): 'accent' | 'warning' | 'danger' {
  if (used === null) return 'accent';
  if (used >= 0.9) return 'danger';
  if (used >= 0.75) return 'warning';
  return 'accent';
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
  if (value === null || value === undefined) return '—';
  return value ? 'On' : 'Off';
}

function inputChrome(theme: Theme) {
  return {
    minHeight: 48,
    borderRadius: theme.radius.sm,
    borderWidth: theme.hairline,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSunken,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    color: theme.colors.text,
    fontSize: theme.type.body.fontSize,
  } as const;
}

/* --------------------------------------------------------------- sheet -- */

function Sheet({
  visible,
  onRequestClose,
  title,
  subtitle,
  children,
}: {
  visible: boolean;
  onRequestClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onRequestClose}
    >
      <View style={styles.sheetRoot}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={onRequestClose}
          accessibilityRole="button"
          accessibilityLabel="Close"
        />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.sheetHost}
        >
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                borderTopLeftRadius: theme.radius.xl,
                borderTopRightRadius: theme.radius.xl,
                padding: theme.spacing.lg,
                gap: theme.spacing.lg,
              },
            ]}
          >
            <View style={styles.sheetHeader}>
              <View style={styles.sheetTitle}>
                <Text variant="headline">{title}</Text>
                {subtitle ? (
                  <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
                    {subtitle}
                  </Text>
                ) : null}
              </View>
              <IconButton label="Close" onPress={onRequestClose}>
                <Icon name="close" size={18} />
              </IconButton>
            </View>
            <ScrollView
              style={styles.sheetBody}
              contentContainerStyle={{ gap: theme.spacing.md }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {children}
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

function Notice({
  tone,
  title,
  body,
}: {
  tone: 'warning' | 'danger' | 'info';
  title: string;
  body: string;
}) {
  const theme = useTheme();
  const color =
    tone === 'warning'
      ? theme.colors.warning
      : tone === 'danger'
        ? theme.colors.danger
        : theme.colors.info;
  return (
    <Surface level="base" padding={theme.spacing.md} style={{ gap: theme.spacing.xs }}>
      <View style={styles.noticeHeader}>
        <Icon name={tone === 'info' ? 'info' : 'warning'} size={16} color={color} />
        <Text variant="captionStrong" style={{ color, flexShrink: 1 }}>
          {title}
        </Text>
      </View>
      <Text variant="caption" tone="secondary">
        {body}
      </Text>
    </Surface>
  );
}

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <Text variant="overline" tone="tertiary">
        {label}
      </Text>
      {children}
      {error ? (
        <Text variant="caption" tone="danger">
          {error}
        </Text>
      ) : hint ? (
        <Text variant="caption" tone="tertiary">
          {hint}
        </Text>
      ) : null}
    </View>
  );
}

/** A hairline between stacked `ListRow`s, inset to the text column. */
function RowDivider() {
  const theme = useTheme();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        height: theme.hairline,
        backgroundColor: theme.colors.separator,
        marginLeft: theme.spacing.lg,
      }}
    />
  );
}

/** Stacks rows in one Surface with hairline separation and no trailing rule. */
function RowGroup({ children }: { children: React.ReactNode[] }) {
  return (
    <Surface>
      {children.map((child, index) => (
        <React.Fragment key={index}>
          {child}
          {index < children.length - 1 ? <RowDivider /> : null}
        </React.Fragment>
      ))}
    </Surface>
  );
}

/* --------------------------------------------------------------- screen -- */

export default function KeyDetailScreen() {
  const theme = useTheme();
  const tier = useCredentialTier();
  const canManage = useCan('keys.manage');
  const profile = useCredentialStore((s) => s.profile);
  const disconnect = useCredentialStore((s) => s.disconnect);

  const params = useLocalSearchParams<{ hash?: string | string[] }>();
  const hash = (Array.isArray(params.hash) ? params.hash[0] : params.hash) ?? '';

  const query = useApiKeys(tier, canManage);
  const updateKey = useUpdateApiKey(tier);
  const deleteKey = useDeleteApiKey(tier);

  const apiKey = useMemo(
    () => (hash ? ((query.data ?? []).find((key) => key.hash === hash) ?? null) : null),
    [hash, query.data]
  );
  const queryClient = useQueryClient();

  /* ---------------------------------------------------------- edit form -- */

  const [name, setName] = useState('');
  const [capMode, setCapMode] = useState<'capped' | 'uncapped'>('uncapped');
  const [capText, setCapText] = useState('');
  const [reset, setReset] = useState<ResetChoice>('never');
  const [keyDisabled, setKeyDisabled] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHashRef = useRef<string | null>(null);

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
    setCapMode(key.limit === null ? 'uncapped' : 'capped');
    setCapText(key.limit === null ? '' : String(key.limit));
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

  const dirty =
    apiKey !== null &&
    (name !== (apiKey.name ?? '') ||
      capMode !== (apiKey.limit === null ? 'uncapped' : 'capped') ||
      nextLimit !== apiKey.limit ||
      nextReset !== asResetChoice(apiKey.limit_reset) ||
      keyDisabled !== (apiKey.disabled ?? false));

  // Reset the form when the key under us changes, and after a save lands — but
  // never over edits the user is in the middle of making. `dirty` is computed
  // during render, so by the time this effect runs it already reflects the new
  // server state: a successful save makes the form match the key again, so the
  // sync happens exactly when it should.
  useEffect(() => {
    if (!apiKey) return;
    const hashChanged = lastHashRef.current !== (apiKey.hash ?? null);
    lastHashRef.current = apiKey.hash ?? null;
    if (hashChanged || !dirty) {
      syncForm(apiKey);
    }
  }, [apiKey, dirty, syncForm]);

  const canSave = dirty && !capError && !nameError && !updateKey.isPending;

  const handleSave = useCallback(() => {
    if (!apiKey?.hash || !canSave) return;
    updateKey.mutate(
      {
        hash: apiKey.hash,
        input: {
          name: name.trim(),
          limit: nextLimit,
          limit_reset: RESET_TO_API[nextReset],
          disabled: keyDisabled,
        },
      },
      {
        onSuccess: () => {
          void haptics.success();
          setSavedAt(Date.now());
          if (savedTimer.current) clearTimeout(savedTimer.current);
          savedTimer.current = setTimeout(() => setSavedAt(null), 2600);
        },
      }
    );
  }, [apiKey, canSave, name, nextLimit, nextReset, keyDisabled, updateKey]);

  /* ------------------------------------------------------------ delete -- */

  const connected = apiKey ? isConnectedKey(apiKey, profile) : false;
  const reportedReset = apiKey ? unlistedReset(apiKey.limit_reset) : null;

  const handleConfirmDelete = useCallback(() => {
    if (!apiKey?.hash || deleteKey.isPending) return;
    deleteKey.mutate(apiKey.hash, {
      onSuccess: async () => {
        setConfirmingDelete(false);
        void haptics.success();
        // Deleting the credential this app is holding removes the app's own
        // access. Say so by actually doing it, rather than leaving a stored key
        // that now 401s on the next request.
        //
        // The cache goes with it. `disconnect()` already drops every cached
        // response, but this is the belt to that suspenders: the previous
        // account's key list (names, hashes, spend caps) must not survive a
        // sign-out and be served intact to whoever connects next.
        if (connected) {
          await disconnect();
          queryClient.clear();
        }
        router.back();
      },
    });
  }, [apiKey, connected, deleteKey, disconnect, queryClient]);

  /* ------------------------------------------------------------- render -- */

  if (!canManage) {
    return (
      <Screen testID="key-detail-screen">
        <GatedState
          capability="keys.manage"
          onRequestManagementKey={() => void Linking.openURL(MANAGEMENT_KEYS_URL)}
        />
      </Screen>
    );
  }

  if (query.isPending) {
    return (
      <Screen testID="key-detail-screen">
        <SkeletonList rows={5} />
      </Screen>
    );
  }

  if (query.isError) {
    return (
      <Screen testID="key-detail-screen">
        <ErrorState error={query.error as ApiError} onRetry={() => void query.refetch()} />
      </Screen>
    );
  }

  if (!apiKey) {
    return (
      <Screen testID="key-detail-screen">
        <EmptyState
          title="Key not found"
          body="This key is not on the account any more, or it was deleted from another device. It may also have been created under a different OpenRouter account than the one this app is connected to."
          action={<Button label="Back to keys" variant="secondary" onPress={() => router.back()} />}
        />
      </Screen>
    );
  }

  const used = capUsed(apiKey);
  const uncapped = apiKey.limit === null;
  const isDisabledKey = apiKey.disabled === true;
  const saveError = updateKey.error ? (updateKey.error as ApiError) : null;
  const deleteError = deleteKey.error ? (deleteKey.error as ApiError) : null;

  return (
    <Screen
      testID="key-detail-screen"
      onRefresh={() => void query.refetch()}
      refreshing={query.isRefetching && !query.isPending}
    >
      <Stack.Screen options={{ title: displayName(apiKey) }} />

      {/* ------------------------------------------------------------ state */}
      <View style={{ gap: theme.spacing.sm }}>
        <View style={styles.chipRow}>
          {isDisabledKey ? (
            <Chip label="Disabled" tone="danger" />
          ) : (
            <Chip label="Active" tone="success" />
          )}
          {uncapped ? (
            <Chip label="No spend cap" tone="warning" />
          ) : (
            <Chip label={`${formatMoney(apiKey.limit)} cap`} tone="neutral" />
          )}
          {apiKey.is_management_key === true ? <Chip label="Management" tone="info" /> : null}
        </View>

        <Text variant="caption" tone="tertiary" tabular numberOfLines={1}>
          {apiKey.label ?? 'No label returned'}
        </Text>
        <Text variant="caption" tone="tertiary">
          {formatLastUpdated(query.dataUpdatedAt)}
        </Text>
      </View>

      {isDisabledKey ? (
        <Notice
          tone="warning"
          title="This key is disabled"
          body="Every request made with it is rejected before it reaches a provider. Re-enabling it restores access immediately, with no other change. OpenRouter records this state as “disabled” on the key."
        />
      ) : null}

      {uncapped ? (
        <Notice
          tone="warning"
          title="This key has no spend cap"
          body="OpenRouter will keep serving requests for it until the account balance runs out. An uncapped key has the largest blast radius on the account — set a cap and a reset period below if this key is not otherwise bounded."
        />
      ) : null}

      {connected ? (
        <Notice
          tone="info"
          title="This is the key this app is connected with"
          body="Deleting it signs the app out. Every screen that needs a Management key stops loading until a new key is entered."
        />
      ) : null}

      {/* ------------------------------------------------------------ usage */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Spend" />
        <Surface>
          <View style={[styles.meterBlock, { padding: theme.spacing.lg, gap: theme.spacing.sm }]}>
            <ProgressMeter
              value={used}
              tone={meterTone(used)}
              caption={
                uncapped
                  ? 'Uncapped'
                  : `${formatMoney(apiKey.usage)} of ${formatMoney(apiKey.limit)}`
              }
              height={8}
            />
            <Text variant="caption" tone="tertiary" tabular>
              {uncapped
                ? `${formatMoney(apiKey.usage)} spent, no ceiling`
                : `${formatPercent(used)} of the cap used · ${formatMoney(apiKey.limit_remaining)} remaining`}
            </Text>
          </View>
        </Surface>
      </Section>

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
            subtitle="Current week"
            value={formatMoney(apiKey.usage_weekly)}
          />
          <ListRow
            title="This month"
            subtitle="Current month"
            value={formatMoney(apiKey.usage_monthly)}
          />
        </RowGroup>
      </Section>

      {/* ------------------------------------------------------------ state */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Key" />
        <RowGroup>
          <ListRow title="Name" value={displayName(apiKey)} />
          <ListRow
            title="Label"
            subtitle="The redacted form, as OpenRouter returns it"
            value={apiKey.label ?? '—'}
          />
          <ListRow title="Type" value={keyTypeLabel(apiKey)} />
          <ListRow
            title="Status"
            value={isDisabledKey ? 'Disabled' : 'Active'}
            valueTone={isDisabledKey ? 'danger' : 'success'}
          />
          <ListRow
            title="Include BYOK spend in this cap"
            subtitle="include_byok_in_limit, as OpenRouter reports it"
            value={onOff(apiKey.include_byok_in_limit)}
            valueTone={apiKey.include_byok_in_limit === null ? 'tertiary' : 'secondary'}
          />
          <ListRow title="Created" value={formatTimestamp(apiKey.created_at)} />
          <ListRow title="Last updated" value={formatTimestamp(apiKey.updated_at)} />
        </RowGroup>
      </Section>

      {/* ------------------------------------------------------------- edit */}
      <Section gap={theme.spacing.md}>
        <SectionHeader title="Edit" />

        <Field label="Name" error={nameError}>
          <TextInput
            value={name}
            onChangeText={setName}
            placeholder="Name"
            placeholderTextColor={theme.colors.textTertiary}
            autoCapitalize="words"
            autoCorrect={false}
            accessibilityLabel="Key name"
            style={inputChrome(theme)}
          />
        </Field>

        <Field
          label="Spend cap"
          hint="OpenRouter rejects requests once the cap is reached, until the reset period refills it."
          error={capError}
        >
          <View style={styles.sheetActions}>
            <Button
              label="No limit"
              variant={capMode === 'uncapped' ? 'primary' : 'secondary'}
              onPress={() => setCapMode('uncapped')}
              style={styles.sheetButton}
              accessibilityHint="Removes the spend cap; this key can spend the whole balance"
            />
            <Button
              label="Set a cap"
              variant={capMode === 'capped' ? 'primary' : 'secondary'}
              onPress={() => setCapMode('capped')}
              style={styles.sheetButton}
            />
          </View>
          {capMode === 'capped' ? (
            <View style={styles.moneyRow}>
              <Text variant="bodyStrong" tone="tertiary" accessibilityElementsHidden>
                $
              </Text>
              <TextInput
                value={capText}
                onChangeText={setCapText}
                placeholder="e.g. 25"
                placeholderTextColor={theme.colors.textTertiary}
                keyboardType="decimal-pad"
                inputMode="decimal"
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="Spend cap in US dollars"
                accessibilityHint="The maximum this key can spend before requests are rejected"
                style={[inputChrome(theme), styles.moneyInput]}
              />
            </View>
          ) : null}
        </Field>

        {capMode === 'capped' ? (
          <Field label="Reset period" hint="How often the cap refills to its full amount.">
            <Segmented
              options={RESET_OPTIONS}
              value={reset}
              onChange={setReset}
              accessibilityLabel="Cap reset period"
            />
            {reportedReset ? (
              // The server reports a cadence the picker cannot express. Say so
              // rather than letting the selector's "Never" stand in for it.
              <Text variant="caption" tone="warning" style={{ marginTop: 6 }}>
                {`OpenRouter reports this cap as resetting ${reportedReset}. The options above cannot express that, so saving will set it to no reset period.`}
              </Text>
            ) : null}
          </Field>
        ) : null}

        <View style={styles.toggleRow}>
          <View style={styles.toggleText}>
            <Text variant="bodyStrong">Disabled</Text>
            <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
              Rejects every request made with this key, without deleting it. Reversible.
            </Text>
          </View>
          <Switch
            value={keyDisabled}
            onValueChange={setKeyDisabled}
            accessibilityLabel="Disable this key"
            accessibilityHint="When on, every request using this key is rejected"
            trackColor={{ false: theme.colors.track, true: theme.colors.danger }}
            thumbColor={theme.colors.surfaceElevated}
            ios_backgroundColor={theme.colors.track}
          />
        </View>

        {saveError ? <ErrorState error={saveError} compact /> : null}

        <Button
          label="Save changes"
          block
          onPress={handleSave}
          disabled={!canSave}
          loading={updateKey.isPending}
          accessibilityHint="Applies the name, spend cap, reset period and disabled state to this key"
        />

        {savedAt ? (
          <Text variant="caption" tone="success" center accessibilityLiveRegion="polite">
            Saved. OpenRouter applied the change to this key.
          </Text>
        ) : null}
      </Section>

      {/* ---------------------------------------------------------- danger -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Danger zone" />
        <Notice
          tone="danger"
          title="Deleting a key cannot be undone"
          body="There is no restore, no archive, and no way to read the key back. Deletion takes effect on the account immediately, not on the next sync."
        />
        {deleteError ? <ErrorState error={deleteError} compact /> : null}
        <Button
          label={`Delete ${displayName(apiKey)}`}
          variant="destructive"
          block
          leading={<Icon name="delete" size={16} />}
          onPress={() => setConfirmingDelete(true)}
          accessibilityHint="Opens a confirmation before permanently deleting this key"
        />
        <Button
          label="Manage keys on openrouter.ai"
          variant="secondary"
          size="sm"
          onPress={() => void Linking.openURL(KEYS_URL)}
          leading={<Icon name="external" size={14} />}
          style={{ alignSelf: 'flex-start' }}
        />
      </Section>

      <Sheet
        visible={confirmingDelete}
        onRequestClose={() => setConfirmingDelete(false)}
        title={`Delete ${displayName(apiKey)}?`}
        subtitle="This cannot be undone"
      >
        <Notice
          tone="danger"
          title="Every client using this key will start failing"
          body="The key is invalid the moment OpenRouter accepts the deletion. Any app, script, CI job or server still holding it gets 401 Unauthorized on its next request and must be given a new key."
        />
        {connected ? (
          <Notice
            tone="danger"
            title="This is the key this app is connected with"
            body="Deleting it signs this app out immediately. Screens that need a Management key will stop loading until you connect a new one."
          />
        ) : null}
        <Text variant="caption" tone="secondary">
          This key has spent {formatMoney(apiKey.usage)} since it was created on{' '}
          {formatTimestamp(apiKey.created_at)}. Usage history stays on the account; only the key
          itself is removed.
        </Text>
        <View style={styles.sheetActions}>
          <Button
            label="Keep the key"
            variant="secondary"
            onPress={() => setConfirmingDelete(false)}
            style={styles.sheetButton}
          />
          <Button
            label="Delete permanently"
            variant="destructive"
            onPress={handleConfirmDelete}
            loading={deleteKey.isPending}
            style={styles.sheetButton}
            accessibilityHint="Permanently deletes this key. This cannot be undone."
          />
        </View>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  meterBlock: { width: '100%' },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  toggleText: { flex: 1 },
  noticeHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  sheetHost: { maxHeight: '92%' },
  sheet: { borderWidth: 0.5, borderBottomWidth: 0 },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  sheetTitle: { flex: 1 },
  sheetBody: { maxHeight: '72%' },
  // `flexWrap` plus an explicit basis (rather than `flex: 1`, whose basis is
  // 0% and therefore never wraps) so a long destructive label gets a
  // full-width button on a 320pt phone instead of an ellipsised one.
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  sheetButton: { flexGrow: 1, flexShrink: 1, flexBasis: 132 },
  moneyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  moneyInput: { flex: 1, fontVariant: ['tabular-nums'] },
});
