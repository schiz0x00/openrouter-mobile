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
 *      trash. Hardware back while the secret is on screen never discards it:
 *      only an explicit dismissal (the "I've saved it" button, the X, the
 *      scrim) drops the string.
 *   2. **Uncapped keys.** `limit: null` is not "we don't know the limit" — it is
 *      "this key can spend the whole balance". The risk is stated once, in a
 *      single compact line under the summary (amber lives only there); each
 *      uncapped row carries one quiet `Uncapped` chip and no meter, instead of
 *      restating the warning three ways above an empty track.
 *
 * The reset-period choices, the display name and the cap caption are shared
 * with the key detail screen via `components/keys/keyForm`, so the two
 * screens cannot drift into different words — or different numbers — for the
 * same key.
 */

import { openExternal } from '../../lib/external';
import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import * as ScreenCapture from 'expo-screen-capture';
import React, {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
} from 'react-native';

import { FreshnessNote } from '../../components/FreshnessNote';
import {
  RESET_OPTIONS,
  RESET_TO_API,
  displayName,
  isKeyCapped,
  capMeterCaption,
  type ResetChoice,
} from '../../components/keys/keyForm';
import { ManagementGate } from '../../components/ManagementGate';
import { Icon } from '../../components/ui/Icon';
import {
  announce,
  Button,
  Chip,
  consumptionTone,
  EmptyState,
  ErrorState,
  ListRow,
  NoKeyState,
  Notice,
  PressableCard,
  ProgressMeter,
  Screen,
  ScreenTitle,
  Segmented,
  Sheet,
  SkeletonList,
  Surface,
  Text,
  TextField,
  useScreenInsets,
} from '../../components/ui';
import { isAmbiguousCreateFailure, useApiKeys, useCreateApiKey } from '../../hooks/queries';
import { rememberCopiedSecret } from '../../lib/storage/clipboardSecret';
import { useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import { summarizeKeyUsage } from '../../lib/analytics/summary';
import { KEYS_URL } from '../../lib/api/capabilities';
import { ApiError } from '../../lib/api/errors';
import type { ApiKey, CreatedApiKey } from '../../lib/api/schemas';
import { formatTimestamp } from '../../lib/format/dates';
import { formatMoney, formatPercent, parseAmountInput } from '../../lib/format/numbers';
import {
  useCan,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
} from '../../state/credential';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import { Spacing } from '../../theme/tokens';

/* --------------------------------------------------------------- helpers -- */

/**
 * §7.2: "`GET /keys` is offset-only — there is no `limit` param and no
 * documented page size. Treat the page size as 100 and say it is unverified."
 *
 * So this is an assumption, not a fact: at or above this many rows the screen
 * stops claiming to be showing all of them, and says the count may be short.
 */
const ASSUMED_KEYS_PAGE_SIZE = 100;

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

type KeyFilter = 'all' | 'uncapped' | 'disabled';

/* ------------------------------------------------------------- key row -- */

interface KeyRowProps {
  title: string;
  subtitle: string;
  value: string;
  /** Capped keys only. Uncapped rows drop the detail: the chip already says it. */
  detail?: string;
  meterValue: number | null;
  meterCaption?: string;
  capped: boolean;
  disabledKey: boolean;
  manageable: boolean;
  accessibilityLabel: string;
  hash: string | null;
  onPress: (hash: string) => void;
}

/**
 * A key row. `ListRow` carries the identity and the spend; a capped key's meter
 * sits directly under the subtitle at full card width, because a 44pt-wide
 * meter cannot express "25% of a $50 cap" and a spend cap is the whole reason
 * this screen exists.
 *
 * An uncapped key renders no meter row at all: its old empty track cost a
 * quarter of the viewport while conveying nothing, and collided visually with
 * a capped key at 0%. The single `Uncapped` chip is the whole statement.
 *
 * Memoised on primitive props with a stable `onPress(hash)`, so a sheet
 * opening or a refetch landing cannot re-render every row on the list.
 */
const KeyRow = memo(function KeyRow({
  title,
  subtitle,
  value,
  detail,
  meterValue,
  meterCaption,
  capped,
  disabledKey,
  manageable,
  accessibilityLabel,
  hash,
  onPress,
}: KeyRowProps) {
  const theme = useTheme();
  const row = (
    <>
      <ListRow
        title={title}
        subtitle={subtitle}
        value={value}
        detail={detail}
        valueTone={disabledKey ? 'disabled' : 'primary'}
        trailing={
          disabledKey ? (
            <Chip label="Disabled" tone="danger" />
          ) : !capped ? (
            <Chip label="Uncapped" tone="neutral" />
          ) : null
        }
      />
      {capped && meterCaption !== undefined ? (
        <View
          style={[
            styles.meterRow,
            { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md },
          ]}
        >
          <ProgressMeter
            value={meterValue}
            tone={consumptionTone(meterValue)}
            caption={meterCaption}
          />
        </View>
      ) : null}
    </>
  );

  // Without a hash there is no detail screen to open, so the row must not
  // present itself as one. A `Pressable` whose handler returns immediately is
  // a dead control: it looks live, it takes the tap, and nothing happens.
  // No card opacity for disabled keys either way: the chip and the disabled
  // value tone carry the state, and fading the whole card multiplied every
  // text colour toward the ground, under contrast minimums.
  if (!manageable || !hash) {
    return (
      <Surface level="base">
        <View accessible accessibilityLabel={accessibilityLabel}>
          {row}
        </View>
      </Surface>
    );
  }

  return (
    <PressableCard
      onPress={() => onPress(hash)}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint="Opens this key's details, where it can be edited or deleted"
    >
      {row}
    </PressableCard>
  );
});

/* --------------------------------------------------------- filter pills -- */

const FILTER_OPTIONS: readonly { value: KeyFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'uncapped', label: 'Uncapped' },
  { value: 'disabled', label: 'Disabled' },
];

function FilterPills({
  value,
  onChange,
  counts,
}: {
  value: KeyFilter;
  onChange: (filter: KeyFilter) => void;
  counts: Record<KeyFilter, number>;
}) {
  const theme = useTheme();
  return (
    <View style={styles.filterRow} accessibilityRole="radiogroup" accessibilityLabel="Filter keys">
      {FILTER_OPTIONS.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            onPress={() => {
              void haptics.selection();
              onChange(option.value);
            }}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={`${option.label}, ${counts[option.value]} ${
              counts[option.value] === 1 ? 'key' : 'keys'
            }`}
            style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
              styles.filterPill,
              {
                borderRadius: theme.radius.pill,
                borderWidth: theme.hairline,
                borderColor: selected ? theme.colors.accent : theme.colors.border,
                backgroundColor: selected ? theme.colors.accentSubtle : theme.colors.surfaceSunken,
              },
              pressed ? styles.pressedPill : null,
              focused
                ? {
                    outlineColor: theme.colors.accent,
                    outlineWidth: 2,
                    outlineStyle: 'solid' as const,
                    borderRadius: theme.radius.pill,
                  }
                : null,
            ]}
          >
            <Text
              variant="caption"
              tone={selected ? 'accent' : 'secondary'}
              style={selected ? styles.filterPillSelected : undefined}
            >
              {option.label} · {counts[option.value]}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/* --------------------------------------------------------- create sheet -- */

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

/**
 * The create form's safe defaults. `capped` at $25 monthly is the app's own
 * advice, preselected so a user who only names the key can never mint an
 * unlimited credential by accident: an uncapped default must be impossible,
 * and the keys test pins both the mode and the amount.
 */
const DEFAULT_CAP_TEXT = '25';

type CapMode = 'capped' | 'uncapped';

const CAP_MODE_OPTIONS = [
  { value: 'capped', label: 'Cap it' },
  { value: 'uncapped', label: 'No limit' },
] as const;

type ExpiryPreset = 'none' | '30d' | '90d';

const EXPIRY_OPTIONS = [
  { value: 'none', label: 'No expiry' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
] as const;

/**
 * The `expires_at` value for a preset: ISO-8601 UTC with mandatory seconds
 * (`YYYY-MM-DDTHH:MM:SSZ`). Minute precision and Unix-seconds are rejected by
 * the route with a 400, and `toISOString()`'s milliseconds would be a third
 * format to be wrong with, so they are stripped. `No expiry` sends `null`.
 */
function expiresAtForPreset(preset: ExpiryPreset, now: Date = new Date()): string | null {
  if (preset === 'none') return null;
  const days = preset === '30d' ? 30 : 90;
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
}

const noop = () => undefined;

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
  const [capMode, setCapMode] = useState<CapMode>('capped');
  const [capText, setCapText] = useState(DEFAULT_CAP_TEXT);
  const [reset, setReset] = useState<ResetChoice>('monthly');
  const [expiry, setExpiry] = useState<ExpiryPreset>('none');
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  // Set synchronously in onSuccess before the screen-capture await, so the
  // sheet cannot be dismissed (stranding the reveal + capture block on a
  // hidden sheet) between mutation settle and reveal.
  const [revealPending, setRevealPending] = useState(false);
  // The reveal swaps in for the form in place, unmounting the Create button
  // the user just pressed. Land focus on the reveal's warning (iOS) so a
  // screen-reader user starts at the warning and swipes on to the field and
  // Copy; Android was already announced in onSuccess, and focusing there is
  // a stub that would double-speak if paired with another announcement.
  const revealRef = useRef<View>(null);
  const wasCreatedRef = useRef(false);
  useEffect(() => {
    if (created && !wasCreatedRef.current) {
      if (Platform.OS === 'ios') {
        const node = revealRef.current ? findNodeHandle(revealRef.current) : null;
        const target = node ?? revealRef.current;
        if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
      }
    }
    wasCreatedRef.current = created !== null;
  }, [created]);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The exact string this flow put on the clipboard, so the auto-clear can
  // tell "the key is still there" from "the user copied a password since".
  const copiedKeyRef = useRef<string | null>(null);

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
  // block is engaged in `handleCreate`'s onSuccess *before* the plaintext is
  // put on screen (an after-paint effect would leave the first frames
  // capturable), and released the moment the key leaves the screen. The
  // caption claims the block only when it actually engaged: web has no such
  // API, and a platform that cannot block capture must not also break key
  // creation — it just must not claim otherwise.
  const [captureBlocked, setCaptureBlocked] = useState(false);
  useEffect(() => {
    if (!created) return;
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
    setCapText(DEFAULT_CAP_TEXT);
    setCapMode('capped');
    setReset('monthly');
    setExpiry('none');
    setCreated(null);
    setRevealPending(false);
    setCaptureBlocked(false);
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
    if (createKey.isPending || revealPending) return;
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
  }, [createKey, onClose, resetForm, revealPending]);

  // Hardware/predictive back is not an explicit dismissal of the reveal: a
  // reflexive back press on the one screen showing an unrepeatable secret
  // must leave the secret on screen. The "I've saved it" button (and the X /
  // scrim, which route through `onRequestClose`) remain the explicit ways out.
  const handleBackRequest = useCallback(() => {
    if (created) return;
    handleClose();
  }, [created, handleClose]);

  const handleCreate = useCallback(() => {
    if (!canSubmit) return;
    createKey.mutate(
      {
        name: name.trim(),
        limit: capMode === 'uncapped' ? null : parsedCap,
        limit_reset: capMode === 'uncapped' ? null : RESET_TO_API[reset],
        expires_at: expiresAtForPreset(expiry),
      },
      {
        onSuccess: (result) => {
          setRevealPending(true);
          // Announce before the reveal renders: the form swaps for the
          // shown-once reveal in place, and a screen-reader user who pressed
          // Create would otherwise hear nothing about the key now on screen.
          announce('Key created. It is shown once — it cannot be retrieved again.');
          void (async () => {
            let blocked = false;
            try {
              await ScreenCapture.preventScreenCaptureAsync();
              blocked = true;
            } catch {
              blocked = false;
            }
            setCaptureBlocked(blocked);
            setCreated(result);
            setRevealPending(false);
            setRevealed(false);
            setCopied(false);
            void haptics.success();
          })();
        },
      }
    );
  }, [canSubmit, capMode, createKey, expiry, name, parsedCap, reset]);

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
    // and the caption/announcement disclose that IME clipboard history may
    // still retain the key until a sensitive-flag native patch ships.
    void Clipboard.setStringAsync(created.key)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        copiedKeyRef.current = created.key;
        rememberCopiedSecret(created.key);
        announce(
          'Key copied. The clipboard clears automatically in about a minute; keyboard clipboard history may still retain it.'
        );
        setCopied(true);
        setCopyFailed(false);
        void haptics.light();
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 2200);
        if (clipboardTimer.current) clearTimeout(clipboardTimer.current);
        clipboardTimer.current = setTimeout(() => {
          clipboardTimer.current = null;
          const expected = copiedKeyRef.current;
          copiedKeyRef.current = null;
          if (expected === null) return;
          void (async () => {
            try {
              // Clear only if the clipboard still holds *this* key, byte for
              // byte. Anything else is the user's own later copy — a password,
              // a code — and overwriting it would destroy content this app
              // never owned. A read that fails (permission denied, web prompt
              // refused) takes the same no-op branch: when we cannot prove
              // the key is still there, we leave the clipboard alone.
              const current = await Clipboard.getStringAsync();
              if (current !== expected) return;
              await Clipboard.setStringAsync('');
            } catch {
              // Nothing left to try. The window has still elapsed, and the
              // caption promised a clear, not a guaranteed one on every platform.
            }
          })();
        }, CLIPBOARD_CLEAR_MS);
      })
      .catch(() => {
        // The copy is the only exit for a key that is about to be shown for the
        // last time, so a swallowed failure is the worst possible outcome.
        announce(
          'Copy failed. Read the key above and copy it by hand before closing — it will not be shown again.'
        );
        setCopied(false);
        setCopyFailed(true);
      });
  }, [created]);

  const createError = createKey.error ? (createKey.error as ApiError) : null;

  return (
    <Sheet
      visible={visible}
      onRequestClose={handleClose}
      onBackRequest={handleBackRequest}
      dismissible={!createKey.isPending && !revealPending}
      title={created ? 'Your new key' : 'Create a key'}
      subtitle={
        created
          ? 'Shown once. It cannot be retrieved again.'
          : 'OpenRouter, via this Management key'
      }
    >
      {created ? (
        <View ref={revealRef} style={{ gap: theme.spacing.lg }}>
          <Notice
            tone="warning"
            title="This is the only time the key will ever be displayed"
            body="OpenRouter does not store a retrievable copy. Put it into your password manager or secret store now — do not paste it into a shared document, a chat, or a git repository. If you dismiss this screen without saving it, the key is gone and you will have to delete it and create another."
          />

          <Surface level="sunken" padding={theme.spacing.md} style={{ gap: theme.spacing.md }}>
            <Text variant="overline" tone="tertiary">
              New key
            </Text>
            <TextField
              accessibilityLabel="The new API key"
              hint={
                revealed
                  ? 'Visible. Activate the hide button to mask it again.'
                  : 'Hidden. Activate the show button to read it.'
              }
              value={created.key}
              onChangeText={noop}
              placeholder="New key"
              editable={false}
              secure={!revealed}
              onSecureToggle={() => setRevealed((value) => !value)}
              secureToggleLabel={revealed ? 'Hide the key' : 'Show the key'}
              mono
              autoComplete="off"
            />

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
              <Text variant="caption" tone="tertiary">
                Copied. The clipboard is cleared automatically about a minute from now while the app
                is running; it may not clear if you close the app sooner, and keyboard clipboard
                history may retain a copy.
              </Text>
            ) : (
              <Text variant="caption" tone="tertiary">
                {captureBlocked
                  ? 'Screen capture is blocked while this key is on screen.'
                  : Platform.OS === 'web'
                    ? 'On web, screenshots are not blocked — save this key somewhere private.'
                    : 'Screen capture could not be blocked on this device — save this key somewhere private.'}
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

          <TextField
            label="Name"
            autoCapitalize="words"
            value={name}
            onChangeText={setName}
            placeholder="What this key is for"
            returnKeyType="next"
            hint="A short description of what this key is used for"
            testID="create-key-name"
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
                if (next === 'uncapped') announce('Warning: This key can spend the entire balance');
              }}
              accessibilityLabel="Spend cap"
            />
            {capMode === 'uncapped' ? (
              <View
                style={styles.warningRow}
                accessible
                accessibilityLabel="Warning: This key can spend the entire balance"
              >
                <Icon name="warning" size={16} color={theme.colors.warning} />
                <Text variant="caption" tone="secondary" style={styles.warningText}>
                  This key can spend the entire balance
                </Text>
              </View>
            ) : null}
          </View>

          {capMode === 'capped' ? (
            <TextField
              accessibilityLabel="Spend cap in US dollars"
              hint="Caps how much this key can spend before OpenRouter starts rejecting it. Leave uncapped only if the key's blast radius is genuinely bounded elsewhere."
              error={capError}
              value={capText}
              onChangeText={setCapText}
              placeholder="e.g. 25"
              keyboardType="decimal-pad"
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
              testID="create-key-cap"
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
                onChange={setReset}
                accessibilityLabel="Cap reset period"
              />
              <Text variant="caption" tone="tertiary">
                How often the cap refills back to its full amount.
              </Text>
            </View>
          ) : null}

          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              Expiry
            </Text>
            <Segmented
              options={EXPIRY_OPTIONS}
              value={expiry}
              onChange={setExpiry}
              accessibilityLabel="Key expiry"
            />
            <Text variant="caption" tone="tertiary">
              After expiry the key stops working. Expiry cannot be changed once the key is created.
            </Text>
          </View>

          {createError && isAmbiguousCreateFailure(createError) ? (
            <Notice
              tone="danger"
              title="This key may already have been created"
              body="The request failed ambiguously, so a live key with this name may already exist even though its secret was never shown. Close this sheet and check the key list (and openrouter.ai/settings/keys) for a new key with this name before creating another — a landed-but-unseen key is live and its secret can never be shown again."
            />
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
              testID="create-key-submit"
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
  // As on Models: the pinned title/create block is a non-scroll sibling, so
  // under iOS native tabs it — not the list below it — must spend the part
  // of the top inset the column did not already pad (`edgeTop - top`, 0
  // wherever `Screen` already clears the bar). The list's
  // `contentInsetAdjustmentBehavior="never"` prevents a second UIKit pad.
  const screenInsets = useScreenInsets();
  const pinnedTopPadding = Math.max(0, screenInsets.edgeTop - screenInsets.top);
  const tier = useCredentialTier();
  const canManage = useCan('keys.manage');
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const warm = useTabWarm(7_000);
  const query = useApiKeys(tier, canManage && warm);
  const online = useIsOnline();
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<KeyFilter>('all');
  const deferredSearch = useDeferredValue(search);
  const needle = deferredSearch.trim().toLowerCase();

  // The search and filter pills are pinned above the list (like Models), so
  // refiltering from mid-scroll must also return the list to its top —
  // otherwise the reader is stranded deep in a refiltered list whose first
  // rows they never saw.
  const listRef = useRef<FlatList<ApiKey>>(null);
  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);

  const handleFilterChange = useCallback(
    (next: KeyFilter) => {
      setFilter(next);
      scrollToTop();
    },
    [scrollToTop]
  );

  const clearSearch = useCallback(() => {
    setSearch('');
    scrollToTop();
  }, [scrollToTop]);

  // Settled (deferred) search changes also land at the top; mount does not.
  const previousNeedleRef = useRef(needle);
  useEffect(() => {
    if (needle === previousNeedleRef.current) return;
    previousNeedleRef.current = needle;
    scrollToTop();
  }, [needle, scrollToTop]);

  const keys = useMemo(() => (query.data ? sortBySpend(query.data) : []), [query.data]);
  // At the assumed page size, "N keys" would be a count of a page presented as
  // a count of an account. See `ASSUMED_KEYS_PAGE_SIZE`.
  const possiblyTruncated = keys.length >= ASSUMED_KEYS_PAGE_SIZE;

  const uncappedCount = useMemo(() => keys.filter((key) => !isKeyCapped(key)).length, [keys]);
  const disabledCount = useMemo(() => keys.filter((key) => key.disabled === true).length, [keys]);
  const filterCounts = useMemo<Record<KeyFilter, number>>(
    () => ({ all: keys.length, uncapped: uncappedCount, disabled: disabledCount }),
    [keys.length, uncappedCount, disabledCount]
  );

  // Spend figures are server-reported sums over purposes the server already
  // computed; a key with unreported usage contributes nothing to a *sum*,
  // and the header says nothing at all rather than calling that sum zero.
  const spendUnreported = useMemo(
    () => keys.some((key) => key.usage === null || key.usage === undefined),
    [keys]
  );
  const totalSpend = useMemo(() => keys.reduce((sum, key) => sum + (key.usage ?? 0), 0), [keys]);
  const genuineZeroSpend = keys.length > 0 && keys.every((key) => key.usage === 0);

  // Aggregate headroom across capped keys, summed from the server's own
  // `limit_remaining` figures only — and only when *every* capped key
  // reported one. A partial sum would understate the headroom while looking
  // exact, so any missing figure omits the segment entirely.
  const headroom = useMemo(() => {
    const cappedKeys = keys.filter((key) => isKeyCapped(key));
    if (cappedKeys.length === 0) return null;
    if (
      !cappedKeys.every((key) => key.limit_remaining !== null && key.limit_remaining !== undefined)
    ) {
      return null;
    }
    return cappedKeys.reduce((sum, key) => sum + (key.limit_remaining ?? 0), 0);
  }, [keys]);

  const visible = useMemo(() => {
    const filtered = keys.filter((key) => {
      if (filter === 'uncapped') return !isKeyCapped(key);
      if (filter === 'disabled') return key.disabled === true;
      return true;
    });
    if (!needle) return filtered;
    return filtered.filter((key) =>
      `${displayName(key)} ${key.label ?? ''} ${key.name ?? ''}`.toLowerCase().includes(needle)
    );
  }, [keys, filter, needle]);

  // Announce the settled result count, debounced and only for an applied
  // filter/search — the unfiltered list is the screen's resting state, not
  // an event worth speaking on every refetch.
  useEffect(() => {
    if (query.isPending || query.isError) return;
    if (filter === 'all' && needle.length === 0) return;
    const id = setTimeout(() => {
      announce(`${visible.length} of ${keys.length} ${keys.length === 1 ? 'key' : 'keys'} shown`);
    }, 350);
    return () => clearTimeout(id);
  }, [visible.length, keys.length, filter, needle, query.isPending, query.isError]);

  const openKey = useCallback((hash: string) => {
    if (!hash) return;
    router.push({ pathname: '/key/[hash]', params: { hash } });
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: ApiKey }) => {
      const summary = summarizeKeyUsage({
        usage: item.usage,
        limit: item.limit,
        limit_remaining: item.limit_remaining,
      });
      const capped = isKeyCapped(item);
      const manageable = typeof item.hash === 'string' && item.hash.length > 0;
      const title = displayName(item);
      const capPercent = formatPercent(summary.limitUsed, { decimals: 0 });

      const accessibilityLabel = [
        title,
        item.disabled === true ? 'disabled' : null,
        `${formatMoney(item.usage)} spent`,
        capped ? `${capPercent} of a ${formatMoney(item.limit)} cap` : 'no spend cap',
        `created ${formatTimestamp(item.created_at)}`,
        manageable ? null : 'not manageable in this app',
      ]
        .filter(Boolean)
        .join(', ');

      return (
        <KeyRow
          title={title}
          subtitle={
            manageable
              ? `${item.label ?? 'No label'} · ${formatTimestamp(item.created_at)}`
              : 'Manage this key at openrouter.ai/settings/keys'
          }
          value={formatMoney(item.usage)}
          detail={capped ? `${capPercent} of cap` : undefined}
          meterValue={summary.limitUsed}
          meterCaption={capped ? capMeterCaption(item) : undefined}
          capped={capped}
          disabledKey={item.disabled === true}
          manageable={manageable}
          accessibilityLabel={accessibilityLabel}
          hash={manageable ? (item.hash as string) : null}
          onPress={openKey}
        />
      );
    },
    [openKey]
  );

  if (credentialPending) {
    return (
      <Screen testID="keys-screen">
        <ScreenTitle title="API keys" />
        <SkeletonList rows={4} />
      </Screen>
    );
  }
  if (credentialStatus === 'disconnected' || credentialStatus === 'invalid') {
    return (
      <Screen testID="keys-screen">
        <ScreenTitle title="API keys" />
        <NoKeyState
          headline={
            credentialStatus === 'invalid' ? 'That key was rejected' : 'No account connected'
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to manage keys.'
              : 'Connect an OpenRouter Management key to create, edit and delete API keys.'
          }
          primaryAction={
            <Button
              label="Connect a key"
              block
              onPress={() =>
                router.push({ pathname: '/connect', params: { intent: 'management' } })
              }
            />
          }
        />
      </Screen>
    );
  }
  if (!canManage) {
    return (
      <Screen testID="keys-screen">
        <ScreenTitle title="API keys" />
        <ManagementGate capability="keys.manage" />
      </Screen>
    );
  }

  const headerSummaryParts: string[] = [];
  if (!query.isPending && !(query.isError && !query.data)) {
    headerSummaryParts.push(
      `${keys.length}${possiblyTruncated ? '+' : ''} ${keys.length === 1 ? 'key' : 'keys'}`
    );
    if (keys.length > 0 && !spendUnreported) {
      headerSummaryParts.push(
        genuineZeroSpend ? 'no spend yet' : `${formatMoney(totalSpend)} spent`
      );
    }
    if (uncappedCount > 0) headerSummaryParts.push(`${uncappedCount} uncapped`);
    if (disabledCount > 0) headerSummaryParts.push(`${disabledCount} disabled`);
    if (headroom !== null) headerSummaryParts.push(`${formatMoney(headroom)} headroom`);
  }
  const headerSummary = headerSummaryParts.join(' · ');

  const filtering = filter !== 'all' || needle.length > 0;
  // Loaded-empty: the EmptyState below carries the sole primary CTA.
  const showHeaderCreate = !(
    !query.isPending &&
    !(query.isError && !query.data) &&
    !filtering &&
    keys.length === 0
  );

  return (
    <Screen
      scroll={false}
      testID="keys-screen"
      onRefresh={() => void query.refetch()}
      refreshing={query.isRefetching && !query.isPending}
    >
      {/* Pinned above the list, outside it: over up to 100 rows a create
          button inside the list header scrolls away with the title. The
          title leads the pinned block so the heading is the first stop in
          visual and VoiceOver order, ahead of the create control. */}
      <View
        testID="keys-pinned-create"
        style={[styles.pinnedCreate, { paddingTop: pinnedTopPadding + theme.spacing.sm }]}
      >
        <ScreenTitle
          title="API keys"
          caption={
            query.isPending
              ? 'Loading keys…'
              : query.isError && !query.data
                ? 'Keys did not load'
                : headerSummary
          }
        />
        {showHeaderCreate ? (
          <Button
            label="Create key"
            block
            onPress={() => setCreating(true)}
            leading={<Icon name="add" size={18} />}
            accessibilityHint="Opens a form that warns you the key is shown only once"
            testID="create-key-button"
          />
        ) : null}
        {/* Search and filters are pinned with the title/Create block, as on
            Models: inside the list header they scroll away over dozens of
            rows and can only be reached by scrolling all the way back. */}
        {keys.length > 0 ? (
          <View style={{ gap: theme.spacing.md }}>
            <TextField
              variant="search"
              accessibilityLabel="Search keys by name or label"
              value={search}
              onChangeText={setSearch}
              placeholder="Search name or label"
              returnKeyType="search"
              onSubmitEditing={scrollToTop}
              onClear={clearSearch}
              clearAccessibilityLabel="Clear search"
              testID="keys-search"
            />
            <FilterPills value={filter} onChange={handleFilterChange} counts={filterCounts} />
          </View>
        ) : null}
      </View>

      <FlatList
        ref={listRef}
        testID="keys-list"
        style={styles.flex}
        // As on Models: the pinned block above the list (not this scroll
        // view's content) is what clears the iOS top inset under
        // `Screen`'s chrome contract, so UIKit must not pad this list
        // again and leave a dead band under the pinned title/create row.
        contentInsetAdjustmentBehavior="never"
        data={visible}
        // Hash-less keys (bulk-provisioned rows the list cannot open) can
        // share a label and a second-precision `created_at`, so the index is
        // the duplicate-safe tiebreaker of last resort.
        keyExtractor={(item, index) =>
          item.hash ? item.hash : `${item.label ?? ''}|${item.created_at ?? ''}|${index}`
        }
        renderItem={renderItem}
        ItemSeparatorComponent={ItemSeparator}
        // No `getItemLayout`: capped and uncapped rows are different heights
        // by design, and a constant would be wrong for one of them.
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={5}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={query.isRefetching && !query.isPending}
            onRefresh={() => void query.refetch()}
            tintColor={theme.colors.textTertiary}
            colors={[theme.colors.accent]}
            progressBackgroundColor={theme.colors.surfaceElevated}
          />
        }
        ListHeaderComponent={
          <View style={styles.header}>
            {/* Rendered whenever a read has landed, fresh or stale: the note
                owns its own 30s tick and focus snap, so its age escalates
                while this tab sits open with no screen-level clock. (The
                old gate re-stamped a screen clock on every read beside
                `dataUpdatedAt`, so the age branch could essentially never
                become true and the note was dead code while fresh.) */}
            {query.dataUpdatedAt > 0 ? (
              <FreshnessNote
                timestamp={query.dataUpdatedAt}
                suffix=""
                error={query.error ?? null}
              />
            ) : null}

            {uncappedCount > 0 && !query.isPending ? (
              <Pressable
                onPress={() => {
                  void haptics.selection();
                  handleFilterChange('uncapped');
                }}
                accessibilityRole="button"
                accessibilityLabel={`${uncappedCount} ${
                  uncappedCount === 1 ? 'key uncapped' : 'keys uncapped'
                } — set a cap. Show uncapped keys`}
                style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
                  styles.warningRow,
                  { minHeight: 44 },
                  pressed ? styles.pressedPill : null,
                  focused
                    ? {
                        outlineColor: theme.colors.accent,
                        outlineWidth: 2,
                        outlineStyle: 'solid' as const,
                        borderRadius: theme.radius.sm,
                      }
                    : null,
                ]}
              >
                <Icon name="warning" size={16} color={theme.colors.warning} />
                <Text variant="caption" tone="secondary" style={styles.warningText}>
                  {`${uncappedCount} ${uncappedCount === 1 ? 'key' : 'keys'} uncapped — set a cap`}
                </Text>
              </Pressable>
            ) : null}

            {possiblyTruncated && !query.isPending && !query.isError ? (
              <Notice
                tone="info"
                title="This may not be every key on the account"
                body="OpenRouter's key list is a single offset page with no documented size. This app asks for one page and assumes 100 rows, so an account with more keys than that shows only the first 100 here. openrouter.ai/settings/keys lists all of them."
              />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          query.isPending &&
          query.data === undefined &&
          (query.fetchStatus === 'paused' || !online) ? (
            <ErrorState
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={() => void query.refetch()}
              busy={query.isFetching}
            />
          ) : query.isPending ? (
            <SkeletonList rows={4} />
          ) : query.isError && !query.data ? (
            <ErrorState
              error={query.error as ApiError}
              onRetry={() => void query.refetch()}
              busy={query.isFetching}
            />
          ) : filtering ? (
            <EmptyState
              compact
              title={
                needle.length > 0
                  ? `No keys match “${deferredSearch.trim()}”`
                  : filter === 'uncapped'
                    ? 'No uncapped keys'
                    : 'No disabled keys'
              }
              body={
                needle.length > 0
                  ? 'Search matches the key name and its redacted label.'
                  : 'Every key is accounted for under this filter.'
              }
              action={
                <Button
                  label="Clear search and filters"
                  variant="secondary"
                  onPress={() => {
                    setSearch('');
                    setFilter('all');
                    scrollToTop();
                  }}
                />
              }
            />
          ) : (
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
          )
        }
        ListFooterComponent={
          visible.length > 0 ? (
            <View style={styles.footer}>
              <Text variant="caption" tone="tertiary">
                Sorted by total spend. Caps and limits are also managed at
                openrouter.ai/settings/keys.
              </Text>
              <Button
                label="Open key settings"
                variant="secondary"
                size="sm"
                onPress={() => openExternal(KEYS_URL)}
                leading={<Icon name="external" size={14} />}
                style={{ alignSelf: 'flex-start' }}
              />
            </View>
          ) : null
        }
      />

      <CreateKeySheet visible={creating} onClose={() => setCreating(false)} />
    </Screen>
  );
}

function ItemSeparator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  meterRow: { marginTop: -4 },
  // `flexWrap` plus an explicit basis (rather than `flex: 1`, whose basis is
  // 0% and therefore never wraps) so a long label gets a full-width button on
  // a 320pt phone instead of an ellipsised one.
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  sheetButton: { flexGrow: 1, flexShrink: 1, flexBasis: 132 },
  sheetButtonWide: { flexBasis: 200 },
  warningRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  warningText: { flexShrink: 1 },
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  filterPill: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.md },
  filterPillSelected: { fontWeight: '700' },
  pressedPill: { opacity: 0.7 },
  // The 640 cap mirrors `Screen`'s scroll-content cap (and the workspaces
  // list): pixel-identical at phone widths, centred and readable on
  // tablet/web, where `scroll={false}` would otherwise stretch the pinned
  // create row and the list edge to edge.
  pinnedCreate: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.sm,
    gap: Spacing.md,
  },
  listContent: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.huge,
  },
  header: { paddingTop: Spacing.sm, paddingBottom: Spacing.md, gap: Spacing.md },
  separator: { height: Spacing.sm },
  footer: { paddingTop: Spacing.lg, gap: Spacing.sm, paddingBottom: Spacing.sm },
});
