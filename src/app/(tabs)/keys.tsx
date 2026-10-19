/**
 * API keys.
 *
 * The whole tab is behind `keys.manage`, because `GET /api/v1/keys` is the
 * account-admin surface: a regular inference key cannot reach it at all. We
 * render `ManagementGate` rather than firing a request and letting it 403, because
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
import * as ScreenCapture from 'expo-screen-capture';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { ManagementGate } from '../../components/ManagementGate';
import {
  Button,
  Chip,
  consumptionTone,
  EmptyState,
  ErrorState,
  IconButton,
  ListRow,
  Notice,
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
import { KEYS_URL } from '../../lib/api/capabilities';
import type { ApiError } from '../../lib/api/errors';
import type { ApiKey, CreatedApiKey } from '../../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../../lib/format/dates';
import { formatMoney, formatPercent, parseAmountInput } from '../../lib/format/numbers';
import { useCan, useCredentialTier } from '../../state/credential';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import type { Theme } from '../../theme/tokens';

/* --------------------------------------------------------------- helpers -- */

/**
 * §7.2: "`GET /keys` is offset-only — there is no `limit` param and no
 * documented page size. Treat the page size as 100 and say it is unverified."
 *
 * So this is an assumption, not a fact: at or above this many rows the screen
 * stops claiming to be showing all of them, and says the count may be short.
 */
const ASSUMED_KEYS_PAGE_SIZE = 100;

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
    // Unreported usage sorts last rather than first: `null` is unavailable,
    // not "spent the least", and ranking it as zero puts the keys we know
    // nothing about at the top of a spend-sorted list.
    const au = a.usage ?? Number.NEGATIVE_INFINITY;
    const bu = b.usage ?? Number.NEGATIVE_INFINITY;
    if (bu !== au) return bu - au;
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
  // Without a hash there is no detail screen to open, so the row must not
  // present itself as one. A `Pressable` whose handler returns immediately is
  // a dead control: it looks live, it takes the tap, and nothing happens.
  const manageable = typeof apiKey.hash === 'string' && apiKey.hash.length > 0;

  const a11y = [
    displayName(apiKey),
    isDisabledKey ? 'disabled' : null,
    `${formatMoney(apiKey.usage)} spent`,
    uncapped ? 'no spend cap' : `${capPercent(used)} of a ${formatMoney(apiKey.limit)} cap`,
    `created ${formatTimestamp(apiKey.created_at)}`,
    manageable ? null : 'not manageable in this app',
  ]
    .filter(Boolean)
    .join(', ');

  const row = (
    <>
      <ListRow
        title={displayName(apiKey)}
        subtitle={
          manageable
            ? `${apiKey.label ?? 'No label'} · ${formatTimestamp(apiKey.created_at)}`
            : 'Manage this key at openrouter.ai/settings/keys'
        }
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
        <ProgressMeter value={used} tone={consumptionTone(used)} caption={meterCaption(apiKey)} />
      </View>
    </>
  );

  if (!manageable) {
    return (
      <Surface level="base" style={{ opacity: isDisabledKey ? 0.72 : 1 }}>
        <View accessible accessibilityLabel={a11y}>
          {row}
        </View>
      </Surface>
    );
  }

  return (
    <PressableCard
      onPress={onPress}
      accessibilityLabel={a11y}
      accessibilityHint="Opens this key's details, where it can be edited or deleted"
      style={{ opacity: isDisabledKey ? 0.72 : 1 }}
    >
      {row}
    </PressableCard>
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
  dismissible = true,
  title,
  subtitle,
  children,
}: {
  visible: boolean;
  onRequestClose: () => void;
  /**
   * When false the scrim, the X and the Android back button stop dismissing.
   * Used while a `POST /keys` is in flight, where a dismissal would drop the
   * only copy of the raw key with the server-side key still created.
   */
  dismissible?: boolean;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reduceMotion ? 'none' : 'slide'}
      statusBarTranslucent
      onRequestClose={dismissible ? onRequestClose : () => {}}
    >
      <View style={styles.sheetRoot}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={dismissible ? onRequestClose : undefined}
          accessibilityRole="button"
          accessibilityLabel="Close"
          accessibilityState={{ disabled: !dismissible }}
          disabled={!dismissible}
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
/**
 * How long a copied key is allowed to sit in the system clipboard.
 *
 * The clipboard is a global, other apps read it, and on iOS it syncs through
 * Universal Clipboard to the user's other devices. A live account credential
 * that stays there indefinitely is a credential the app has effectively handed
 * to every app on the device. The window is long enough to paste into a
 * password manager and short enough to be a mitigation.
 */
const CLIPBOARD_CLEAR_MS = 60_000;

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
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // `resetForm` clears the timer on the normal dismissal path, but this sheet
  // is mounted for the lifetime of the tab, so leaving the tab with the timer
  // still armed would fire it at a component that is going away.
  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      // Deliberately *not* the clipboard timer: clearing the clipboard is a
      // promise to the user that has to survive this component. The callback
      // touches no React state, so it is safe to let it run after unmount.
    },
    []
  );

  // §7.2: screen capture is blocked on the one surface that shows the raw key
  // — screenshots, screen recordings and the iOS app switcher's snapshot. The
  // guard is released the moment the key leaves the screen, and failures are
  // ignored: web has no such API, and a platform that cannot block capture must
  // not also break key creation.
  useEffect(() => {
    if (!created) return;
    void ScreenCapture.preventScreenCaptureAsync().catch(() => {});
    return () => {
      void ScreenCapture.allowScreenCaptureAsync().catch(() => {});
    };
  }, [created]);

  const parsedCap = useMemo(() => parseAmountInput(capText), [capText]);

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
    setCopyFailed(false);
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, []);

  const handleClose = useCallback(() => {
    // A `POST /keys` in flight is the only unrepeatable operation in the app:
    // the raw key comes back exactly once. Closing now would drop that response
    // on the floor with the server-side key already created, leaving a live
    // credential nobody has ever seen. Every dismissal path — scrim, X, the
    // Cancel button, the Android back button — funnels through here, so one
    // guard covers all of them. `isPending` flips false on success or error, and
    // at that point the sheet is showing the key or the error, and closing is
    // safe again.
    if (createKey.isPending) return;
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
    //
    // §7.2 also asks for `{ android: { isSensitive: true } }` here. The pinned
    // `expo-clipboard` (~57.0.2) has no such option — not in
    // `SetStringOptions`, and not in the Android module, which builds the clip
    // from `inputFormat` alone — so passing it would be a key the platform
    // silently ignores while the app implied a protection it does not have.
    // The auto-clear below is the mitigation this dependency *can* deliver,
    // and the caption under the buttons says so rather than leaving the user
    // to discover it.
    void Clipboard.setStringAsync(created.key)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        setCopied(true);
        setCopyFailed(false);
        void haptics.light();
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 2200);
        if (clipboardTimer.current) clearTimeout(clipboardTimer.current);
        clipboardTimer.current = setTimeout(() => {
          clipboardTimer.current = null;
          void Clipboard.setStringAsync('').catch(() => {
            // Nothing left to try. The window has still elapsed, and the
            // caption promised a clear, not a guaranteed one on every platform.
          });
        }, CLIPBOARD_CLEAR_MS);
      })
      .catch(() => {
        // The copy is the only exit for a key that is about to be shown for the
        // last time, so a swallowed failure is the worst possible outcome.
        setCopied(false);
        setCopyFailed(true);
      });
  }, [created]);

  const createError = createKey.error ? (createKey.error as ApiError) : null;

  return (
    <Sheet
      visible={visible}
      onRequestClose={handleClose}
      dismissible={!createKey.isPending}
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
                importantForAutofill="no"
                spellCheck={false}
                // Explicit "none", not the absence of a value: RN only falls
                // back to `autoComplete`'s mapping when `textContentType` is
                // null/undefined, and `autoComplete` is Android-only. Left as
                // "password" on iOS this offers to write the raw key into the
                // user's iCloud Keychain, which is exactly the copy-outside-
                // the-app the app's own privacy copy denies exists.
                textContentType="none"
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

            {copyFailed ? (
              // The copy is the only exit this screen offers, so a failure is
              // not a quiet inconvenience — the user has to be told now, while
              // the key is still readable.
              <Text variant="caption" tone="danger">
                The clipboard refused the copy. Read the key above and copy it by hand before
                dismissing this screen — it will not be shown again.
              </Text>
            ) : copied ? (
              <Text variant="caption" tone="tertiary" accessibilityLiveRegion="polite">
                Copied. The clipboard is cleared automatically about a minute from now.
              </Text>
            ) : (
              <Text variant="caption" tone="tertiary">
                Screen capture is blocked while this key is on screen.
              </Text>
            )}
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
  // A key that reported no usage contributes nothing to a *sum*; the list
  // itself renders a dash for it via `formatMoney(null)`.
  const totalSpend = useMemo(() => keys.reduce((sum, key) => sum + (key.usage ?? 0), 0), [keys]);
  const uncappedCount = useMemo(() => keys.filter((key) => key.limit === null).length, [keys]);
  const disabledCount = useMemo(() => keys.filter((key) => key.disabled === true).length, [keys]);
  // At the assumed page size, "N keys" would be a count of a page presented as
  // a count of an account. See `ASSUMED_KEYS_PAGE_SIZE`.
  const possiblyTruncated = keys.length >= ASSUMED_KEYS_PAGE_SIZE;

  if (!canManage) {
    return (
      <Screen testID="keys-screen">
        <ManagementGate capability="keys.manage" />
      </Screen>
    );
  }

  const headerSummary = [
    `${keys.length}${possiblyTruncated ? '+' : ''} ${keys.length === 1 ? 'key' : 'keys'}`,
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

      {possiblyTruncated && !query.isPending && !query.isError ? (
        <Notice
          tone="info"
          title="This may not be every key on the account"
          body="OpenRouter's key list is a single offset page with no documented size. This app asks for one page and assumes 100 rows, so an account with more keys than that shows only the first 100 here. openrouter.ai/settings/keys lists all of them."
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
              // The row is a plain surface when there is no hash to open; the
              // handler above is then unreachable by construction.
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
