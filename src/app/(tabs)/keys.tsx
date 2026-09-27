/**
 * API keys.
 *
 * The whole tab is behind `keys.manage`, because `GET /api/v1/keys` is the
 * account-admin surface: a regular inference key cannot reach it at all. We
 * render `GatedState` rather than firing a request and letting it 403, because
 * "you need a different key" is a property of the credential the user chose,
 * not a failure they caused.
 *
 * Two things this screen is unusually careful about:
 *
 *   1. **The reveal-once secret.** `POST /api/v1/keys` returns the raw key
 *      exactly once, on any OpenRouter surface, forever. It is never written to
 *      the vault, to AsyncStorage, to a query cache, or to a log. It exists in
 *      exactly two places while the create sheet is open — this component's
 *      state, and the create mutation's `data` — and both are dropped the
 *      moment the sheet closes, so the only way out is the clipboard or the
 *      trash.
 *   2. **Uncapped keys.** `limit: null` is not "we don't know the limit" — it is
 *      "this key can spend the whole balance". It is called out in a row, in the
 *      header summary, and again on the key's own screen.
 */

import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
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
  PressableCard,
  ProgressMeter,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  SkeletonList,
  Surface,
  Text,
} from '../../components/ui';
import { useApiKeys, useCreateApiKey } from '../../hooks/queries';
import { summarizeKeyUsage } from '../../lib/analytics/summary';
import { KEYS_URL, MANAGEMENT_KEYS_URL } from '../../lib/api/capabilities';
import type { ApiError } from '../../lib/api/errors';
import type { ApiKey, CreatedApiKey } from '../../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../../lib/format/dates';
import { formatMoney, formatPercent } from '../../lib/format/numbers';
import { useCan, useCredentialTier } from '../../state/credential';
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

function displayName(key: ApiKey): string {
  return key.name?.trim() || key.label || 'Unnamed key';
}

/**
 * 0..1 of the cap consumed, or `null` for an uncapped key.
 *
 * The fields are picked explicitly rather than passing `key` wholesale:
 * `summarizeKeyUsage` was written against `GET /api/v1/key`, whose booleans are
 * `boolean | null`, while `ApiKey` is looser still. Naming them keeps this call
 * honest and makes the coupling to the helper visible.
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
 * "used of cap", rendered exactly as the key's own screen renders it. The two
 * used to disagree — this one compacted to "$1.2K of $2K" while the detail
 * screen said "$1,234.56 of $2,000" for the same two numbers, which reads as
 * two different accounts rather than one key seen twice.
 */
function meterCaption(key: ApiKey): string {
  if (key.limit === null) return 'No spend cap';
  return `${formatMoney(key.usage)} of ${formatMoney(key.limit)}`;
}

/**
 * Share of the cap consumed, as a whole percentage — the same rounding the
 * `ProgressMeter` under this row uses for its own readout, so the two numbers
 * on one card can never disagree by a decimal place.
 */
function capPercent(used: number | null): string {
  return formatPercent(used, { decimals: 0 });
}

/**
 * Sorts by spend, descending. The expensive key is the one that decides whether
 * this screen is read carefully, so it is the one that is on top. Ties fall back
 * to oldest-first, which is stable and matches how the list is normally read.
 */
function sortBySpend(keys: ApiKey[]): ApiKey[] {
  return [...keys].sort((a, b) => {
    if (b.usage !== a.usage) return b.usage - a.usage;
    const at = a.created_at ? Date.parse(a.created_at) : Number.POSITIVE_INFINITY;
    const bt = b.created_at ? Date.parse(b.created_at) : Number.POSITIVE_INFINITY;
    return (
      (Number.isNaN(at) ? Number.POSITIVE_INFINITY : at) -
      (Number.isNaN(bt) ? Number.POSITIVE_INFINITY : bt)
    );
  });
}

/* ------------------------------------------------------------- key row -- */

/**
 * A key row. `ListRow` carries the identity and the spend; the meter sits under
 * it at full card width because a 44pt-wide meter cannot express "25% of a $50
 * cap" and a spend cap is the whole reason this screen exists.
 */
function KeyRow({ apiKey, onPress }: { apiKey: ApiKey; onPress: () => void }) {
  const theme = useTheme();
  const used = capUsed(apiKey);
  const isDisabledKey = apiKey.disabled === true;
  const uncapped = apiKey.limit === null;

  const a11y = [
    displayName(apiKey),
    isDisabledKey ? 'disabled' : null,
    `${formatMoney(apiKey.usage)} spent`,
    uncapped ? 'no spend cap' : `${capPercent(used)} of a ${formatMoney(apiKey.limit)} cap`,
    `created ${formatTimestamp(apiKey.created_at)}`,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <PressableCard
      onPress={onPress}
      accessibilityLabel={a11y}
      accessibilityHint="Opens this key's details, where it can be edited or deleted"
      style={{ opacity: isDisabledKey ? 0.72 : 1 }}
    >
      <ListRow
        title={displayName(apiKey)}
        subtitle={`${apiKey.label ?? 'No label'} · ${formatTimestamp(apiKey.created_at)}`}
        value={formatMoney(apiKey.usage)}
        detail={uncapped ? 'Uncapped' : `${capPercent(used)} of cap`}
        valueTone={isDisabledKey ? 'disabled' : 'primary'}
        trailing={
          isDisabledKey ? (
            <Chip label="Disabled" tone="danger" />
          ) : uncapped ? (
            <Chip label="No cap" tone="warning" />
          ) : null
        }
      />
      <View
        style={[
          styles.meterRow,
          { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md },
        ]}
      >
        <ProgressMeter value={used} tone={meterTone(used)} caption={meterCaption(apiKey)} />
      </View>
    </PressableCard>
  );
}

/* ------------------------------------------------------------- notice -- */

function Notice({
  tone,
  title,
  body,
}: {
  tone: 'warning' | 'info' | 'danger';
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
  const iconName = tone === 'info' ? 'info' : 'warning';

  return (
    <Surface level="base" padding={theme.spacing.md} style={{ gap: theme.spacing.xs }}>
      <View style={styles.noticeHeader}>
        <Icon name={iconName} size={16} color={color} />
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

/* --------------------------------------------------------------- sheet -- */

/**
 * A bottom sheet built on the platform `Modal`, so it inherits the system
 * focus, escape and back-button behaviour instead of re-implementing it. The
 * scrim is a real dismiss target and every control inside is labelled.
 */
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
                gap: theme.spacing.md,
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
              contentContainerStyle={{ gap: theme.spacing.lg, paddingBottom: theme.spacing.md }}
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

/* --------------------------------------------------------------- field -- */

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

/** Input chrome, entirely from the theme so it is legible in both schemes. */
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

/* --------------------------------------------------------- create sheet -- */

/**
 * The create flow, in two steps that must not be collapsed into one.
 *
 * Step 1 warns that the key is shown once, *before* the request is made — after
 * the fact the warning is a formality, because the user already holds the only
 * copy. Step 2 shows the secret with a copy action, a mask toggle, and a single
 * explicit dismissal; dismissing drops the string from component state *and*
 * resets the create mutation, because the response body — the only other place
 * the string exists — is cached there until the mutation is reset.
 */
function CreateKeySheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const theme = useTheme();
  const tier = useCredentialTier();
  const createKey = useCreateApiKey(tier);

  const [name, setName] = useState('');
  const [capMode, setCapMode] = useState<'capped' | 'uncapped'>('uncapped');
  const [capText, setCapText] = useState('');
  const [reset, setReset] = useState<ResetChoice>('monthly');
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const parsedCap = useMemo(() => {
    const cleaned = capText.replace(/[^0-9.]/g, '');
    if (cleaned === '') return null;
    const value = Number(cleaned);
    return Number.isFinite(value) ? value : null;
  }, [capText]);

  const capError =
    capMode === 'capped'
      ? parsedCap === null || parsedCap <= 0
        ? 'Enter a cap above $0, or switch back to no limit.'
        : null
      : null;

  const canSubmit = name.trim().length > 0 && capError === null && !createKey.isPending;

  const resetForm = useCallback(() => {
    setName('');
    setCapText('');
    setCapMode('uncapped');
    setReset('monthly');
    setCreated(null);
    setRevealed(false);
    setCopied(false);
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, []);

  const handleClose = useCallback(() => {
    // The secret dies with the sheet. It was never written anywhere else.
    resetForm();
    // …except in the mutation cache. `POST /keys` returns the only copy of the
    // secret in the response, and TanStack Query holds that response in
    // `mutation.data` for the life of the component. Dropping component state
    // alone therefore left the raw key sitting in a long-lived object that
    // outlives the sheet, and nothing on screen said so. `reset()` returns the
    // mutation to its idle state and the string with it.
    createKey.reset();
    onClose();
  }, [createKey, onClose, resetForm]);

  const handleCreate = useCallback(() => {
    if (!canSubmit) return;
    createKey.mutate(
      {
        name: name.trim(),
        limit: capMode === 'uncapped' ? null : parsedCap,
        limit_reset: capMode === 'uncapped' ? null : RESET_TO_API[reset],
      },
      {
        onSuccess: (result) => {
          setCreated(result);
          setRevealed(false);
          setCopied(false);
          void haptics.success();
        },
      }
    );
  }, [canSubmit, capMode, createKey, name, parsedCap, reset]);

  const handleCopy = useCallback(() => {
    if (!created) return;
    // The only sanctioned exit for the secret. The clipboard is the user's
    // own paste target — never a log, never storage we control.
    void Clipboard.setStringAsync(created.key).then(() => {
      setCopied(true);
      void haptics.light();
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2200);
    });
  }, [created]);

  const createError = createKey.error ? (createKey.error as ApiError) : null;

  return (
    <Sheet
      visible={visible}
      onRequestClose={handleClose}
      title={created ? 'Your new key' : 'Create a key'}
      subtitle={
        created
          ? 'Shown once. It cannot be retrieved again.'
          : 'OpenRouter, via this Management key'
      }
    >
      {created ? (
        <View style={{ gap: theme.spacing.lg }}>
          <Notice
            tone="warning"
            title="This is the only time the key will ever be displayed"
            body="OpenRouter does not store a retrievable copy. Put it into your password manager or secret store now — do not paste it into a shared document, a chat, or a git repository. If you dismiss this screen without saving it, the key is gone and you will have to delete it and create another."
          />

          <Surface level="sunken" padding={theme.spacing.md} style={{ gap: theme.spacing.md }}>
            <Text variant="overline" tone="tertiary">
              New key
            </Text>
            <View style={styles.secretRow}>
              <TextInput
                value={created.key}
                editable={false}
                // Masked until explicitly revealed: a key shown in a screenshot
                // or over someone's shoulder is a key that has leaked.
                secureTextEntry={!revealed}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                spellCheck={false}
                textContentType="password"
                accessibilityLabel="The new API key"
                accessibilityHint="Hidden. Activate the show or hide button to read it."
                style={[
                  inputChrome(theme),
                  {
                    flex: 1,
                    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
                  },
                ]}
              />
              <IconButton
                label={revealed ? 'Hide the key' : 'Show the key'}
                onPress={() => setRevealed((value) => !value)}
              >
                <Icon name={revealed ? 'lock' : 'key'} size={18} />
              </IconButton>
            </View>

            <Text variant="caption" tone="tertiary">
              {created.name ?? name} · {formatTimestamp(created.created_at)}
            </Text>

            <View style={styles.sheetActions}>
              <Button
                label={copied ? 'Copied' : 'Copy key'}
                variant="secondary"
                onPress={handleCopy}
                leading={<Icon name="copy" size={16} />}
                style={styles.sheetButton}
              />
              <Button
                label="I've saved it"
                onPress={handleClose}
                style={styles.sheetButton}
                accessibilityHint="Closes this sheet and permanently discards the key from this screen"
              />
            </View>
          </Surface>
        </View>
      ) : (
        <View style={{ gap: theme.spacing.lg }}>
          <Notice
            tone="warning"
            title="You will only see this key once"
            body="OpenRouter returns the raw key exactly once, at the moment it is created. This app shows it on this screen and stores it nowhere — not in the keychain, not in a cache, not in a log. If you lose it, you must delete the key and create another."
          />

          <Field label="Name">
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder="What this key is for"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="words"
              autoCorrect={false}
              returnKeyType="next"
              accessibilityLabel="Key name"
              accessibilityHint="A short description of what this key is used for"
              style={inputChrome(theme)}
            />
          </Field>

          <Field
            label="Spend cap"
            hint="Caps how much this key can spend before OpenRouter starts rejecting it. Leave uncapped only if the key's blast radius is genuinely bounded elsewhere."
            error={capError}
          >
            <View style={styles.sheetActions}>
              <Button
                label="No limit"
                variant={capMode === 'uncapped' ? 'primary' : 'secondary'}
                onPress={() => setCapMode('uncapped')}
                style={{ flex: 1 }}
                accessibilityHint="This key will be able to spend the entire account balance"
              />
              <Button
                label="Cap it"
                variant={capMode === 'capped' ? 'primary' : 'secondary'}
                onPress={() => setCapMode('capped')}
                style={{ flex: 1 }}
              />
            </View>
            {capMode === 'capped' ? (
              <View style={styles.secretRow}>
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
                  accessibilityHint="The maximum this key can spend before it is rejected"
                  style={[inputChrome(theme), styles.moneyInput]}
                />
              </View>
            ) : null}
          </Field>

          {capMode === 'capped' ? (
            <Field label="Reset period" hint="How often the cap refills back to its full amount.">
              <View style={styles.segments}>
                <Segmented
                  options={RESET_OPTIONS}
                  value={reset}
                  onChange={setReset}
                  accessibilityLabel="Cap reset period"
                />
              </View>
            </Field>
          ) : null}

          {createError ? <ErrorState error={createError} compact /> : null}

          <View style={styles.sheetActions}>
            <Button
              label="Cancel"
              variant="ghost"
              onPress={handleClose}
              style={styles.sheetButton}
            />
            <Button
              label="Create key"
              onPress={handleCreate}
              loading={createKey.isPending}
              disabled={!canSubmit}
              style={[styles.sheetButton, styles.sheetButtonWide]}
              leading={<Icon name="add" size={16} />}
            />
          </View>
        </View>
      )}
    </Sheet>
  );
}

/* --------------------------------------------------------------- screen -- */

export default function KeysScreen() {
  const theme = useTheme();
  const tier = useCredentialTier();
  const canManage = useCan('keys.manage');
  const query = useApiKeys(tier, canManage);
  const [creating, setCreating] = useState(false);

  const keys = useMemo(() => (query.data ? sortBySpend(query.data) : []), [query.data]);
  const totalSpend = useMemo(() => keys.reduce((sum, key) => sum + key.usage, 0), [keys]);
  const uncappedCount = useMemo(() => keys.filter((key) => key.limit === null).length, [keys]);
  const disabledCount = useMemo(() => keys.filter((key) => key.disabled === true).length, [keys]);

  if (!canManage) {
    return (
      <Screen testID="keys-screen">
        <GatedState
          capability="keys.manage"
          onRequestManagementKey={() => void Linking.openURL(MANAGEMENT_KEYS_URL)}
        />
      </Screen>
    );
  }

  const headerSummary = [
    `${keys.length} ${keys.length === 1 ? 'key' : 'keys'}`,
    `${formatMoney(totalSpend)} spent`,
    uncappedCount > 0 ? `${uncappedCount} uncapped` : null,
    disabledCount > 0 ? `${disabledCount} disabled` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Screen
      testID="keys-screen"
      onRefresh={() => void query.refetch()}
      refreshing={query.isRefetching && !query.isPending}
    >
      <View style={{ gap: theme.spacing.xs }}>
        <Text variant="title1">API keys</Text>
        <Text variant="caption" tone="tertiary" tabular>
          {query.isPending ? 'Loading keys…' : headerSummary}
        </Text>
        <Text variant="caption" tone="tertiary">
          {formatLastUpdated(query.dataUpdatedAt)}
        </Text>
      </View>

      <Button
        label="Create key"
        block
        onPress={() => setCreating(true)}
        leading={<Icon name="add" size={18} />}
        accessibilityHint="Opens a form that warns you the key is shown only once"
      />

      {uncappedCount > 0 && !query.isPending ? (
        <Notice
          tone="warning"
          title={`${uncappedCount} ${uncappedCount === 1 ? 'key has' : 'keys have'} no spend cap`}
          body="An uncapped key can spend the whole account balance in a single burst. It is the largest blast radius on the account; give it a cap and a monthly reset."
        />
      ) : null}

      <SectionHeader title="By spend, highest first" />

      {query.isPending ? <SkeletonList rows={4} /> : null}

      {query.isError ? (
        <ErrorState error={query.error as ApiError} onRetry={() => void query.refetch()} />
      ) : null}

      {!query.isPending && !query.isError && keys.length === 0 ? (
        <EmptyState
          title="No API keys yet"
          body="Keys you create on openrouter.ai, or from this tab, appear here with their spend and limits. Creating one is the fastest way to scope a project to its own budget."
          action={
            <Button
              label="Create key"
              onPress={() => setCreating(true)}
              leading={<Icon name="add" size={16} />}
            />
          }
        />
      ) : null}

      {!query.isPending && !query.isError && keys.length > 0 ? (
        <Section gap={theme.spacing.sm}>
          {keys.map((key, index) => (
            <KeyRow
              key={key.hash ?? `key-${index}`}
              apiKey={key}
              onPress={() => {
                if (!key.hash) return;
                router.push({ pathname: '/key/[hash]', params: { hash: key.hash } });
              }}
            />
          ))}
        </Section>
      ) : null}

      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="caption" tone="tertiary">
          Sorted by total spend. Caps and limits are also managed at openrouter.ai/settings/keys.
        </Text>
        <Button
          label="Open key settings"
          variant="secondary"
          size="sm"
          onPress={() => void Linking.openURL(KEYS_URL)}
          leading={<Icon name="external" size={14} />}
          style={{ alignSelf: 'flex-start' }}
        />
      </View>

      <CreateKeySheet visible={creating} onClose={() => setCreating(false)} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  meterRow: { marginTop: -4 },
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
  // 0% and therefore never wraps) so a long label gets a full-width button on
  // a 320pt phone instead of an ellipsised one.
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  sheetButton: { flexGrow: 1, flexShrink: 1, flexBasis: 132 },
  sheetButtonWide: { flexBasis: 200 },
  segments: { flexDirection: 'row' },
  secretRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  moneyInput: { flex: 1, fontVariant: ['tabular-nums'] },
});
