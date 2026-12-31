/**
 * API keys, behind `keys.manage`: GET /keys is account-admin, so a regular
 * inference key gets `ManagementGate` instead of a request that would 403.
 *
 * The created key is returned once and never persisted: it lives only in
 * sheet state (and the mutation cache, reset on close). Closing mid-POST or
 * via hardware back on the reveal must not drop it sight-unseen.
 * Uncapped keys (`limit: null`) carry one `Uncapped` chip and no meter.
 * Form copy is shared with the key detail screen via `components/keys/keyForm`.
 */

import { openExternalOrSay } from '../../lib/external';
import * as Clipboard from 'expo-clipboard';
import { router, useIsFocused } from 'expo-router';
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
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type TextInput,
} from 'react-native';

import { FreshnessNote } from '../../components/FreshnessNote';
import {
  CAP_MODE_OPTIONS,
  NAME_HINT,
  NAME_PLACEHOLDER,
  RESET_OPTIONS,
  RESET_TO_API,
  UNCAPPED_TERM,
  KEY_NAME_MAX_LENGTH,
  displayName,
  isKeyCapped,
  sanitiseLabelFallback,
  capKeyNameForSubmit,
  capMeterCaption,
  resetCaption,
  type CapMode,
  type ResetChoice,
} from '../../components/keys/keyForm';

import { ManagementGate } from '../../components/ManagementGate';
import { Icon } from '../../components/ui/Icon';
import { SHEET_PANEL_PADDING_X } from '../../components/ui/Sheet';
import { ScreenRefreshControl } from '../../components/ui/Screen';
import {
  announce,
  Button,
  Chip,
  consumptionTone,
  EmptyState,
  ErrorState,
  IconButton,
  ListRow,
  NoKeyState,
  Notice,
  PressableCard,
  ProgressMeter,
  Screen,
  ScreenTitle,
  Segmented,
  Sheet,
  Skeleton,
  SkeletonPulse,
  Surface,
  Text,
  TextField,
  useScaledLineHeight,
  useScreenInsets,
} from '../../components/ui';
import { NO_KEY_HEADLINES } from '../../components/ui/States';
import { useQueryClient } from '@tanstack/react-query';
import {
  isAmbiguousCreateFailure,
  settleOrPaused,
  useApiKeys,
  useCreateApiKey,
  useNowBucket,
} from '../../hooks/queries';
import { acquireScreenCaptureProtection, hasCaptureProtectionGap } from '../../lib/screenCapture';
import {
  CLIPBOARD_AUTOCLEAR_CLAIM,
  clearCopiedSecretNow,
  rememberCopiedSecret,
} from '../../lib/storage/clipboardSecret';
import { onCredentialClearedExternally } from '../../lib/storage/vault';
import { useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import {
  compareOldestFirst,
  KEYS_PAGE_SIZE,
  sortByTodaySpend,
  todaySpend,
} from '../../lib/analytics/keyWatch';
import { sumKeyUsage, summarizeKeyHeadroom, summarizeKeyUsage } from '../../lib/analytics/summary';
import { KEYS_URL } from '../../lib/api/capabilities';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import type { ApiKey, CreatedApiKey } from '../../lib/api/schemas';
import { expiryState, formatLastUpdated, formatTimestamp } from '../../lib/format/dates';
import { formatMoney, formatPercent, parseAmountInput } from '../../lib/format/numbers';
import {
  useCan,
  useCredentialEpoch,
  useCredentialError,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
  useIsRevalidating,
} from '../../state/credential';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import { Spacing } from '../../theme/tokens';

// Re-exported for the key detail screen and tests; defined in keyForm.
export { capKeyNameForSubmit, KEY_NAME_MAX_LENGTH };

/* --------------------------------------------------------------- helpers -- */

/**
 * Sorts by spend, descending. The expensive key is the one that decides whether
 * this screen is read carefully, so it is the one that is on top. Ties fall back
 * to oldest-first, which is stable and matches how the list is normally read.
 */
function sortBySpend(keys: ApiKey[]): ApiKey[] {
  return [...keys].sort((a, b) => {
    // Unreported usage (null) sorts last, not as zero spend.
    const au = a.usage ?? Number.NEGATIVE_INFINITY;
    const bu = b.usage ?? Number.NEGATIVE_INFINITY;
    if (bu !== au) return bu - au;
    return compareOldestFirst(a, b);
  });
}

/**
 * Display-only chunking of the revealed key (long unbroken strings wrap
 * unreliably). Copy always writes the raw key, and the text is
 * non-selectable so no manual copy can bypass clipboard auto-clear.
 */
export function chunkKeyForDisplay(key: string, chunkSize = 24): string {
  const chunks: string[] = [];
  for (let i = 0; i < key.length; i += chunkSize) chunks.push(key.slice(i, i + chunkSize));
  return chunks.join('\n');
}

/**
 * Chars per revealed line for this window/font scale, clamped [8, 24].
 * Available width subtracts the real sheet/field chrome (imported
 * `SHEET_PANEL_PADDING_X`, so padding changes cannot drift from this math).
 */
export function revealedChunkSize(
  windowWidth: number,
  fontScale: number,
  spacing: { lg: number; md: number; sm: number },
  monoFontSize: number
): number {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const sheetWidth = Math.min(
    Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 360,
    640
  );
  const chrome = SHEET_PANEL_PADDING_X * 2 + spacing.md * 4 + 36 + spacing.sm;
  const charWidth = 0.6 * monoFontSize * scale;
  const fits = Math.floor(Math.max(0, sheetWidth - chrome) / charWidth);
  return Math.min(24, Math.max(8, fits));
}

// Key rows stack their chip under the spend value in ListRow's trailing column.

/**
 * Spoken and shown copy disclosure: never promise more than auto-clear can
 * deliver (no clear after process death; web promises nothing). Platform
 * extras are appended to the shared auto-clear claim.
 */
function copiedKeyDisclosure(): string {
  if (Platform.OS === 'web') {
    return 'Key copied. The clipboard may not clear automatically on web — clear it manually after pasting; keyboard history may retain a copy.';
  }
  if (Platform.OS === 'ios') {
    return `Key copied — ${CLIPBOARD_AUTOCLEAR_CLAIM}; it may sync to nearby devices via Universal Clipboard, and keyboard history may retain a copy. It may not clear if you close the app sooner.`;
  }
  return `Key copied — ${CLIPBOARD_AUTOCLEAR_CLAIM}; Android may show a clipboard preview of the key, and keyboard history may still retain it. It may not clear if you close the app sooner.`;
}

type KeyFilter = 'all' | 'uncapped' | 'disabled';

type KeySort = 'total' | 'today';

const SORT_OPTIONS: readonly { value: KeySort; label: string; spokenLabel: string }[] = [
  { value: 'total', label: 'Total', spokenLabel: 'Total spend' },
  { value: 'today', label: 'Today', spokenLabel: 'Today’s spend, UTC day' },
];

/**
 * Announcements ride `announce()` alone: a screen-local live region would
 * double-speak on web and swallow identical repeats on native.
 */

/* ------------------------------------------------------------- key row -- */

interface KeyRowProps {
  title: string;
  subtitle: string;
  value: string;
  /** Today's spend, or that it is not reported. */
  today: string;
  /** Capped keys only. Uncapped rows drop the detail: the chip already says it. */
  detail?: string;
  meterValue: number | null;
  meterCaption?: string;
  capped: boolean;
  disabledKey: boolean;
  /**
   * Status chip precedence: disabled > expired > expiring-soon > uncapped.
   */
  expired: boolean;
  expiringSoon: boolean;
  manageable: boolean;
  accessibilityLabel: string;
  hash: string | null;
  onPress: (hash: string) => void;
}

/**
 * A key row: capped keys get a full-width meter under the subtitle;
 * uncapped keys render no meter (an empty track reads as 0%). Memoised on
 * primitive props so sheet/refetch renders don't re-render every row.
 */
const KeyRow = memo(function KeyRow({
  title,
  subtitle,
  value,
  today,
  detail,
  meterValue,
  meterCaption,
  capped,
  disabledKey,
  expired,
  expiringSoon,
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
        titleTone={disabledKey ? 'secondary' : 'primary'}
        subtitle={subtitle}
        // Spend, detail and chip ride ListRow's trailing-value column
        // (shared 45% cap); alignItems pins the value to the title top.
        value={value}
        valueTone={disabledKey ? 'secondary' : 'primary'}
        detail={detail}
        trailingBelow={
          disabledKey ? (
            <Chip label="Disabled" tone="danger" />
          ) : expired ? (
            <Chip label="Expired" tone="danger" />
          ) : expiringSoon ? (
            <Chip label="Expiring soon" tone="warning" />
          ) : !capped ? (
            <Chip label={UNCAPPED_TERM} tone="neutral" />
          ) : null
        }
        style={{ alignItems: 'flex-start' }}
      />
      {/* Its own full-width line, so it wraps at large text. */}
      <Text
        variant="caption"
        tone="secondary"
        tabular
        style={[
          styles.meterRow,
          { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md },
        ]}
      >
        {today}
      </Text>
      {capped && meterCaption !== undefined ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
          style={[
            styles.meterRow,
            { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md },
          ]}
        >
          {/* AT-hidden: the row label already states spend, percent and cap. */}
          <ProgressMeter
            value={meterValue}
            tone={consumptionTone(meterValue)}
            caption={meterCaption}
            animate={false}
          />
        </View>
      ) : null}
    </>
  );

  // No hash (or not manageable) means no detail screen: render plain, not
  // as a dead tappable card, and don't fade disabled rows (contrast).
  if (!manageable || !hash) {
    // Plain surface: visibly not a button.
    return (
      <Surface level="plain" bordered={false} radius={0}>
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

const FilterPills = memo(function FilterPills({
  value,
  onChange,
  counts,
  truncated = false,
}: {
  value: KeyFilter;
  onChange: (filter: KeyFilter) => void;
  counts: Record<KeyFilter, number>;
  truncated?: boolean;
}) {
  const theme = useTheme();
  // Web radios need one roving tab stop, aria-checked and arrow-key
  // selection (Segmented pattern, ported for the pill design/counts).
  const pillRefs = useRef<({ focus?: () => void } | null)[]>([]);
  const selectedIndex = FILTER_OPTIONS.findIndex((option) => option.value === value);
  const tabStopIndex = selectedIndex >= 0 ? selectedIndex : 0;
  const selectAt = useCallback(
    (i: number) => {
      const option = FILTER_OPTIONS[i];
      if (!option) return;
      void haptics.selection();
      onChange(option.value);
      if (Platform.OS === 'web') pillRefs.current[i]?.focus?.();
    },
    [onChange]
  );
  const neighbourIndex = useCallback((from: number, direction: 1 | -1): number => {
    const len = FILTER_OPTIONS.length;
    return (((from + direction) % len) + len) % len;
  }, []);
  return (
    <View style={styles.filterRow} accessibilityRole="radiogroup" accessibilityLabel="Filter keys">
      {FILTER_OPTIONS.map((option, i) => {
        const selected = option.value === value;
        const tabbable = i === tabStopIndex;
        return (
          <Pressable
            key={option.value}
            ref={(r) => {
              pillRefs.current[i] = r;
            }}
            onPress={() => {
              void haptics.selection();
              onChange(option.value);
            }}
            accessibilityRole="radio"
            {...(Platform.OS === 'web'
              ? ({
                  tabIndex: tabbable ? 0 : -1,
                  'aria-checked': selected,
                  onKeyDown: (e: {
                    key: string;
                    preventDefault?: () => void;
                    repeat?: boolean;
                  }) => {
                    if (e.repeat) return;
                    if (e.key === ' ') {
                      e.preventDefault?.();
                      void haptics.selection();
                      onChange(option.value);
                    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                      e.preventDefault?.();
                      selectAt(neighbourIndex(i, 1));
                    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                      e.preventDefault?.();
                      selectAt(neighbourIndex(i, -1));
                    } else if (e.key === 'Home') {
                      e.preventDefault?.();
                      selectAt(0);
                    } else if (e.key === 'End') {
                      e.preventDefault?.();
                      selectAt(FILTER_OPTIONS.length - 1);
                    }
                  },
                } as Record<string, unknown>)
              : null)}
            // TalkBack reads radios from accessibilityState.checked.
            accessibilityState={{ selected, checked: selected }}
            accessibilityLabel={`${option.label}, ${counts[option.value]}${truncated ? '+' : ''} ${
              // "1+ key" is self-contradictory: a truncated count is a
              // lower bound, so it pluralises, never singular.
              truncated || counts[option.value] !== 1 ? 'keys' : 'key'
            }`}
            style={({
              pressed,
              hovered,
              focused,
            }: {
              pressed: boolean;
              hovered?: boolean;
              focused?: boolean;
            }) => [
              styles.filterPill,
              {
                borderRadius: theme.radius.pill,
                borderWidth: theme.hairline,
                // Plain border on surfaceSunken is near-invisible; use borderStrong.
                borderColor: selected ? theme.colors.accent : theme.colors.borderStrong,
                backgroundColor: selected ? theme.colors.accentSubtle : theme.colors.surfaceSunken,
              },
              pressed || (hovered && !selected)
                ? { backgroundColor: theme.colors.surfacePressed }
                : null,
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
              numberOfLines={2}
              style={[styles.filterPillText, selected ? styles.filterPillSelected : undefined]}
            >
              {option.label} · {counts[option.value]}
              {truncated ? '+' : ''}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

/* --------------------------------------------------------- create sheet -- */

/**
 * Safe create defaults: capped $25 monthly, preselected so naming a key
 * can never mint an unlimited credential by accident.
 */
const DEFAULT_CAP_TEXT = '25';

type ExpiryPreset = 'none' | '30d' | '90d';

const EXPIRY_OPTIONS = [
  { value: 'none', label: 'No expiry' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
] as const;

/**
 * Preset -> ISO-8601 UTC with seconds (`...SSZ`); minute precision and
 * milliseconds are 400s. `none` sends null.
 */
function expiresAtForPreset(preset: ExpiryPreset, now: Date = new Date()): string | null {
  if (preset === 'none') return null;
  const days = preset === '30d' ? 30 : 90;
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Own component so the window-dimension subscription exists only while a
 * created key is on screen. The key block reserves its revealed height in
 * both states, so Show/Hide swaps glyphs in place without layout jump.
 */
function CreatedKeyReveal({
  createdKey,
  revealed,
  onToggleReveal,
}: {
  createdKey: string;
  revealed: boolean;
  onToggleReveal: () => void;
}) {
  const theme = useTheme();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const chunkSize = revealedChunkSize(
    windowWidth,
    fontScale,
    theme.spacing,
    theme.type.mono.fontSize
  );
  // RN scales Text line boxes by fontScale but not dp styles: scale the
  // reserve by the same sanitised scale revealedChunkSize uses.
  const fontScaleSanitised = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const reservedKeyHeight =
    Math.ceil(createdKey.length / chunkSize) * theme.type.mono.lineHeight * fontScaleSanitised;
  return (
    <View
      style={[
        styles.revealedKeyField,
        {
          // borderStrong so the hairline edge survives on surface.
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
          borderRadius: theme.radius.sm,
          backgroundColor: theme.colors.surface,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: theme.spacing.sm,
          gap: theme.spacing.sm,
        },
      ]}
    >
      <View style={styles.revealedKeyTextWrap}>
        <View style={{ minHeight: reservedKeyHeight }}>
          {revealed ? (
            <Text
              variant="mono"
              selectable={false}
              testID="created-key-value"
              accessibilityLabel="The new API key, visible"
              accessibilityHint="Visible. Activate the Hide the key button to mask it again, or use Copy key to copy it — copying is preferable to having the key read aloud."
            >
              {chunkKeyForDisplay(createdKey, chunkSize)}
            </Text>
          ) : (
            <Text
              variant="mono"
              selectable={false}
              testID="created-key-masked"
              accessibilityLabel="The new API key, hidden"
              accessibilityHint="Hidden. Activate the Show the key button to read it."
            >
              {'•'.repeat(chunkSize)}
            </Text>
          )}
        </View>
        <Text variant="caption" tone="tertiary">
          {revealed
            ? 'Visible. Activate Hide the key to mask it again.'
            : 'Hidden. Activate Show the key to read it.'}
        </Text>
      </View>
      <IconButton
        label={revealed ? 'Hide the key' : 'Show the key'}
        size={36}
        onPress={onToggleReveal}
      >
        <Icon name={revealed ? 'eye-off' : 'eye'} size={18} tone="tertiary" />
      </IconButton>
    </View>
  );
}

/**
 * Two-step create: warn before the POST, then reveal with copy + explicit
 * dismissal. Dismissing drops the secret from state and resets the
 * mutation (its cached response is the only other copy).
 */
function CreateKeySheetInner({
  visible,
  onClose,
  invokerRef,
}: {
  visible: boolean;
  onClose: () => void;
  /** The Create invoker (header/empty-state button), for the Sheet's
   *  return-focus on dismiss. */
  invokerRef: React.RefObject<unknown>;
}) {
  const theme = useTheme();
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const tier = useCredentialTier();
  const createKey = useCreateApiKey(tier);

  const [name, setName] = useState('');
  const [capMode, setCapMode] = useState<CapMode>('capped');
  const [capText, setCapText] = useState(DEFAULT_CAP_TEXT);
  const [reset, setReset] = useState<ResetChoice>('monthly');
  const [expiry, setExpiry] = useState<ExpiryPreset>('none');
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  // Set synchronously in onSuccess so the sheet can't be dismissed mid-reveal.
  const [revealPending, setRevealPending] = useState(false);
  // The reveal replaces the pressed Create button: land focus on its
  // warning heading so screen-reader users start there.
  const revealRef = useRef<any>(null);
  // Latch: `created` flips before the secure gate mounts the reveal, so
  // the callback ref fires the focus move when the heading actually mounts.
  const pendingRevealFocusRef = useRef(false);
  // iOS: VoiceOver focus. Web: DOM-focus the heading (tabIndex -1) so focus
  // isn't stranded on <body>. Android: announcement only (focus is a stub).
  const deliverRevealFocus = useCallback((node: any) => {
    if (Platform.OS === 'ios') {
      const target = findNodeHandle(node) ?? node;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else if (Platform.OS === 'web') {
      try {
        const dom = (findNodeHandle(node) ?? node) as { focus?: () => void } | null;
        dom?.focus?.();
      } catch {
        // Best-effort: the announcement above still carries the context.
      }
    }
  }, []);
  const focusRevealNode = useCallback(
    (node: any) => {
      revealRef.current = node;
      if (node == null || !pendingRevealFocusRef.current) return;
      if (Platform.OS !== 'ios' && Platform.OS !== 'web') return;
      pendingRevealFocusRef.current = false;
      deliverRevealFocus(node);
    },
    [deliverRevealFocus]
  );
  const wasCreatedRef = useRef(false);
  useEffect(() => {
    if (created && !wasCreatedRef.current && (Platform.OS === 'ios' || Platform.OS === 'web')) {
      pendingRevealFocusRef.current = true;
      // Already mounted (a render path without the secure gate): focus now
      // and disarm, rather than waiting for a remount that may not come.
      if (revealRef.current != null) {
        const node = revealRef.current;
        pendingRevealFocusRef.current = false;
        deliverRevealFocus(node);
      }
    }
    wasCreatedRef.current = created !== null;
  }, [created, deliverRevealFocus]);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Generation-guards clipboard continuations after reset/close.
  const copyGenerationRef = useRef(0);
  // Cap field ref for the Name field's Next key.
  const capInputRef = useRef<TextInput>(null);
  // Set on sibling-tab wipe: the reveal must die with the wipe and a late
  // create landing must not resurrect it. Cleared on new create.
  const externallyClearedRef = useRef(false);
  // Synchronous single-flight latch: render-derived disabled state can lag
  // a second tap past `canSubmit`, which would mint two live keys.
  const createInFlightRef = useRef(false);

  // Clear the copied-feedback timer on unmount; the clipboard auto-clear
  // timer deliberately survives (it touches no React state).
  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      // Deliberately *not* the clipboard timer: clearing the clipboard is a
      // promise to the user that has to survive this component. The callback
      // touches no React state, so it is safe to let it run after unmount.
    },
    []
  );

  /**
   * Screen capture is blocked before the plaintext lands (engaged in
   * onSuccess, released when the key leaves). The caption claims the block
   * only when it actually engaged; web has no such API.
   */
  const [captureBlocked, setCaptureBlocked] = useState(false);
  // Ref-counted guard only (never direct prevent/allow, which would clear
  // FLAG_SECURE under stacked holders). Requested-flag set synchronously
  // before the acquire await; unmount inside it releases on resolve.
  const mountedRef = useRef(true);
  const captureRequestedRef = useRef(false);
  const captureReleaseRef = useRef<(() => void) | null>(null);
  const releaseScreenCapture = useCallback(() => {
    captureRequestedRef.current = false;
    const release = captureReleaseRef.current;
    captureReleaseRef.current = null;
    release?.();
  }, []);
  // Registered from first mount so an unmount mid-acquire still releases.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      createInFlightRef.current = false;
      captureRequestedRef.current = false;
      const release = captureReleaseRef.current;
      captureReleaseRef.current = null;
      release?.();
    };
  }, []);

  const parsedCap = useMemo(() => parseAmountInput(capText), [capText]);

  const capError =
    capMode === 'capped'
      ? parsedCap === null || parsedCap <= 0
        ? 'Enter a cap above $0, or switch back to no limit.'
        : null
      : null;

  // Controls disabled while pending: a mid-flight edit would be silently
  // discarded by the reveal, restating only the minted key.
  const formDisabled = createKey.isPending || revealPending;
  const canSubmit = name.trim().length > 0 && capError === null && !formDisabled;

  const resetForm = useCallback(() => {
    copyGenerationRef.current += 1;
    createInFlightRef.current = false;
    setName('');
    setCapText(DEFAULT_CAP_TEXT);
    setCapMode('capped');
    setReset('monthly');
    setExpiry('none');
    setCreated(null);
    setRevealPending(false);
    releaseScreenCapture();
    setCaptureBlocked(false);
    setRevealed(false);
    setCopied(false);
    setCopyFailed(false);
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, [releaseScreenCapture]);

  // Sibling-tab wipe: kill the revealed secret with the wipe. Keyed on the
  // external-clear event, not credential status — a same-tab verdict flip
  // mid-reveal must not reset the sheet.
  const resetMutationRef = useRef(createKey.reset);
  useEffect(() => {
    resetMutationRef.current = createKey.reset;
  });
  useEffect(
    () =>
      onCredentialClearedExternally(() => {
        externallyClearedRef.current = true;
        resetForm();
        resetMutationRef.current();
        onClose();
      }),
    [onClose, resetForm]
  );

  const handleClose = useCallback(() => {
    // Mid-POST close would drop the once-only secret while the server key
    // already exists. All dismissal paths funnel here, so one guard covers
    // scrim, X, Cancel and Android back.
    if (createKey.isPending || revealPending) return;
    // The secret dies with the sheet. It was never written anywhere else.
    resetForm();
    // Also reset the mutation: its cached response holds the only other
    // copy of the secret and would outlive the sheet.
    createKey.reset();
    onClose();
  }, [createKey, onClose, resetForm, revealPending]);

  // Hardware back on the reveal is not a dismissal: announce and stay.
  // Explicit dismissal routes through handleClose.
  const handleBackRequest = useCallback(() => {
    if (created) {
      announce('This key is shown once. Use “I have saved it” to close.');
      return;
    }
    handleClose();
  }, [created, handleClose]);

  const handleCreate = useCallback(() => {
    if (!canSubmit) return;
    // Single-flight latch: checked/set synchronously before mutate().
    if (createInFlightRef.current) return;
    createInFlightRef.current = true;
    externallyClearedRef.current = false;
    createKey.mutate(
      {
        name: capKeyNameForSubmit(name.trim()),
        limit: capMode === 'uncapped' ? null : parsedCap,
        limit_reset: capMode === 'uncapped' ? null : RESET_TO_API[reset],
        expires_at: expiresAtForPreset(expiry),
      },
      {
        onError: (err) => {
          createInFlightRef.current = false;
          if (isAmbiguousCreateFailure(err as ApiError)) {
            announce(
              'This key may already have been created. Close this sheet and check the key list before creating another.'
            );
          }
        },
        onSuccess: (result) => {
          setRevealPending(true);
          // No announcement yet: the async capture engage (or a wipe/unmount
          // during it) may suppress the reveal; announce only once it lands.
          void (async () => {
            let blocked = false;
            // Set before the await: an unmount mid-engage clears the flag and
            // the continuation releases instead of storing the hold.
            captureRequestedRef.current = true;
            try {
              const release = await acquireScreenCaptureProtection();
              if (
                !mountedRef.current ||
                !captureRequestedRef.current ||
                externallyClearedRef.current
              ) {
                createInFlightRef.current = false;
                release();
                return;
              }
              captureReleaseRef.current = release;
              // A resolved acquire isn't proof of full protection (web noop,
              // failed iOS engage): reconcile with the gap report before
              // claiming "blocked"; the caption takes its honest branch.
              blocked = Platform.OS !== 'web' && !hasCaptureProtectionGap();
            } catch {
              blocked = false;
              captureRequestedRef.current = false;
            }
            if (!mountedRef.current || externallyClearedRef.current) {
              createInFlightRef.current = false;
              return;
            }
            // Reveal is landing: announce now, clear the latch.
            announce('Key created. It is shown once — it cannot be retrieved again.');
            createInFlightRef.current = false;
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
    // Only sanctioned exit for the secret (clipboard is the user's paste
    // target, never a log/storage we control). Pinned expo-clipboard has
    // no Android sensitive flag, so auto-clear is the mitigation and the
    // disclosure says IME history may retain the key.
    const generation = ++copyGenerationRef.current;
    const keyAtCopy = created.key;
    void Clipboard.setStringAsync(keyAtCopy)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        // Registry owns the compare-then-clear timer (survives sheet close).
        // Registration is unguarded: the secret is on the clipboard even if
        // the sheet closed mid-write.
        rememberCopiedSecret(keyAtCopy);
        // Wipe landed mid-write: register-then-clear-now so the late
        // registration doesn't resurrect coverage over the wiped session.
        if (externallyClearedRef.current) {
          void clearCopiedSecretNow();
          return;
        }
        if (generation !== copyGenerationRef.current || !mountedRef.current) return;
        announce(copiedKeyDisclosure());
        setCopied(true);
        setCopyFailed(false);
        void haptics.light();
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 2200);
      })
      .catch(() => {
        if (generation !== copyGenerationRef.current || !mountedRef.current) return;
        // Copy is the only exit for a once-only key: failure must be loud.
        announce(
          'Copy failed. Reveal the key with the Show the key button, then read it above and copy it by hand before closing — it will not be shown again.'
        );
        setCopied(false);
        setCopyFailed(true);
      });
  }, [created]);

  const createError = createKey.error ? (createKey.error as ApiError) : null;

  return (
    <>
      <Sheet
        visible={visible}
        onRequestClose={handleClose}
        onBlockedBack={() => announce('Please wait while your key is being created.')}
        onBackRequest={handleBackRequest}
        dismissible={!createKey.isPending && !revealPending}
        returnFocus={{ ref: invokerRef, label: 'Create key' }}
        resetKey={created ? 'revealed' : 'form'}
        secure={created != null}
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
              <Text
                ref={focusRevealNode as never}
                variant="overline"
                tone="tertiary"
                accessibilityRole="header"
                accessibilityLabel="New key. Shown once — it cannot be retrieved again."
                // Web: focusable so the latched reveal-focus move can DOM-focus it.
                {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
              >
                New key
              </Text>
              {/*
                Non-selectable chunked Text, never a TextInput: manual copy must not
                bypass handleCopy's auto-clear registry.
              */}
              <CreatedKeyReveal
                createdKey={created.key}
                revealed={revealed}
                onToggleReveal={() => setRevealed((value) => !value)}
              />

              <Text variant="caption" tone="tertiary">
                {[
                  created.name ?? name,
                  formatTimestamp(created.created_at) === '—'
                    ? null
                    : formatTimestamp(created.created_at),
                  // Minted cap/reset restated from the server record.
                  created.limit === null || created.limit === undefined
                    ? 'No spend cap'
                    : `${formatMoney(created.limit)} cap`,
                  typeof created.limit_reset === 'string' && created.limit_reset.length > 0
                    ? `resets ${created.limit_reset}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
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

              {/* Copy feedback and capture warning stack independently. */}
              {copyFailed ? (
                // Failure must be loud while the key is still readable.
                <Text variant="caption" tone="danger">
                  The clipboard refused the copy. Reveal the key with Show the key, then read it
                  above and copy it by hand before dismissing this screen — it will not be shown
                  again.
                </Text>
              ) : copied ? (
                <Text variant="caption" tone="tertiary">
                  {copiedKeyDisclosure()}
                </Text>
              ) : null}
              <Text variant="caption" tone="tertiary">
                {Platform.OS === 'web'
                  ? 'On web, screenshots are not blocked — save this key somewhere private.'
                  : captureBlocked
                    ? 'Screen capture is fully blocked while this key is on screen.'
                    : 'Screen capture could not be blocked on this device — save this key somewhere private.'}
              </Text>
            </Surface>
          </View>
        ) : (
          <View style={{ gap: theme.spacing.lg }}>
            <Notice
              tone="warning"
              title="You will only see this key once"
              body={
                // Web persists a one-way hash comparator (session storage) so a
                // reload can still clear the clipboard: say so before copying.
                Platform.OS === 'web'
                  ? 'OpenRouter returns the raw key exactly once, when it is created. This app shows it only here — it is not saved to this device, keychain, disk or log. If you copy it, the app keeps a one-way hash of it in this tab’s session storage until the copied key is cleared or this tab session ends, solely so a reload can still clear the clipboard. If you lose it, delete the key and create another.'
                  : 'OpenRouter returns the raw key exactly once, when it is created. This app shows it only here — it is not saved to this device, keychain, disk or log. If you copy it, the app holds it in memory for up to about a minute to clear the clipboard, then discards it. If you lose it, delete the key and create another.'
              }
            />

            <TextField
              label="Name"
              disabled={formDisabled}
              autoCapitalize="words"
              maxLength={KEY_NAME_MAX_LENGTH}
              value={name}
              onChangeText={setName}
              placeholder={NAME_PLACEHOLDER}
              returnKeyType="next"
              // Next must move: focus cap when mounted, else dismiss keyboard.
              onSubmitEditing={() => {
                if (capMode === 'capped') capInputRef.current?.focus();
                else Keyboard.dismiss();
              }}
              hint={NAME_HINT}
              testID="create-key-name"
            />

            <View style={{ gap: theme.spacing.xs }}>
              <Text variant="overline" tone="tertiary">
                Spend cap
              </Text>
              <Segmented
                options={CAP_MODE_OPTIONS}
                disabled={formDisabled}
                value={capMode}
                onChange={(next) => {
                  setCapMode(next);
                  if (next === 'uncapped')
                    announce('Warning: This key can spend the entire balance');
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
                label="Cap amount (USD)"
                inputRef={capInputRef}
                disabled={formDisabled}
                hint="How much of your credits this key can spend. Choose No limit only if something else will stop it before it can spend your entire balance."
                error={capError}
                // Slice covers platforms ignoring maxLength.
                maxLength={32}
                value={capText}
                onChangeText={(text) => setCapText(text.slice(0, 32))}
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
                footer={
                  // Always mounted at caption height so parse validity doesn't shift layout.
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
                  disabled={formDisabled}
                  value={reset}
                  onChange={setReset}
                  accessibilityLabel="Cap reset period"
                />
                <Text variant="caption" tone="tertiary">
                  {resetCaption(reset)}
                </Text>
              </View>
            ) : null}

            <View style={{ gap: theme.spacing.xs }}>
              <Text variant="overline" tone="tertiary">
                Expiry
              </Text>
              <Segmented
                options={EXPIRY_OPTIONS}
                disabled={formDisabled}
                value={expiry}
                onChange={setExpiry}
                accessibilityLabel="Key expiry"
              />
              <Text variant="caption" tone="tertiary">
                After expiry the key stops working. Expiry cannot be changed once created.
              </Text>
            </View>

            {createError && isAmbiguousCreateFailure(createError) ? (
              <Notice
                tone="danger"
                alert
                title="This key may already have been created"
                body="The request failed ambiguously, so a live key with this name may already exist even though its secret was never shown. Close this sheet and check the key list (and openrouter.ai/settings/keys) for a new key with this name before creating another — a landed-but-unseen key is live and its secret can never be shown again."
              />
            ) : null}
            {/* No generic ErrorState here: its retry remedy would contradict
              the check-the-list instruction and risk a duplicate key. */}
            {createError && !isAmbiguousCreateFailure(createError) ? (
              <ErrorState error={createError} compact announceOnMount />
            ) : null}

            <View style={styles.sheetActions}>
              <Button
                label="Cancel"
                variant="ghost"
                disabled={createKey.isPending || revealPending}
                accessibilityHint={
                  createKey.isPending || revealPending
                    ? 'Please wait while your key is being created'
                    : undefined
                }
                onPress={handleClose}
                style={styles.sheetButton}
              />
              <Button
                label="Create key"
                onPress={handleCreate}
                accessibilityHint={
                  name.trim().length === 0
                    ? 'Enter a key name to create it'
                    : capError
                      ? 'Fix the cap amount above to create this key'
                      : undefined
                }
                loading={createKey.isPending || revealPending}
                disabled={!canSubmit}
                style={[styles.sheetButton, styles.sheetButtonWide]}
                leading={<Icon name="add" size={16} />}
                testID="create-key-submit"
              />
            </View>
          </View>
        )}
      </Sheet>
    </>
  );
}

/**
 * Memoised: mounted for the tab's lifetime with stable props, so root
 * re-renders must not re-run the hidden form.
 */
const CreateKeySheet = memo(CreateKeySheetInner);

/* --------------------------------------------------------------- screen -- */

function KeysCardSkeleton() {
  const theme = useTheme();
  // Line-box heights scale with fontScale.
  const bodyHeight = useScaledLineHeight(theme.type.body.lineHeight);
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const calloutHeight = useScaledLineHeight(theme.type.callout.lineHeight);
  return (
    <SkeletonPulse style={{ gap: theme.spacing.md }}>
      {[0, 1, 2].map((i) => (
        <Surface key={i} level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.sm }}>
          {/* Mirrors the real row's geometry so the meter lands in place. */}
          <View style={{ flexDirection: 'row', gap: theme.spacing.md }}>
            <View style={{ flex: 1, minWidth: 0, gap: theme.spacing.sm }}>
              <Skeleton width="55%" height={bodyHeight} />
              <Skeleton width="40%" height={captionHeight} />
            </View>
            <Skeleton width={64} height={calloutHeight} />
          </View>
          <Skeleton width="100%" height={8} radius={theme.radius.pill} />
          {/* The meter's caption line ("$x of $y") under the track. */}
          <Skeleton width="45%" height={captionHeight} />
        </Surface>
      ))}
    </SkeletonPulse>
  );
}

/**
 * Search+filter bars and the pinned block reserved at real heights while
 * pending, so cards don't teleport when the credential/data lands.
 */

function KeysSearchSkeleton() {
  const theme = useTheme();
  const bodyHeight = useScaledLineHeight(theme.type.bodyStrong.lineHeight);
  const searchBarHeight = Math.max(theme.spacing.huge, bodyHeight + theme.spacing.sm * 2);
  return (
    <View testID="keys-search-skeleton" style={{ gap: theme.spacing.md }}>
      <Skeleton height={searchBarHeight} radius={theme.radius.md} />
      <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
        {[0, 1, 2].map((i) => (
          <Skeleton
            key={i}
            height={44}
            radius={theme.radius.pill}
            style={{ flex: 1, minWidth: 0 }}
          />
        ))}
      </View>
    </View>
  );
}

function KeysPendingSkeleton() {
  const theme = useTheme();
  const screenInsets = useScreenInsets();
  const pinnedTopPadding = Math.max(0, screenInsets.edgeTop - screenInsets.top);
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const bodyHeight = useScaledLineHeight(theme.type.bodyStrong.lineHeight);
  const buttonBarHeight = Math.max(44, bodyHeight + theme.spacing.sm * 2);
  return (
    <>
      <View
        testID="keys-pending-pinned"
        style={[
          styles.pinnedCreate,
          {
            borderBottomWidth: theme.hairline,
            borderBottomColor: theme.colors.border,
            paddingTop: pinnedTopPadding + theme.spacing.sm,
          },
        ]}
      >
        <SkeletonPulse accessibilityLabel={null} style={{ gap: theme.spacing.md }}>
          <View>
            <ScreenTitle title="API keys" />
            <Skeleton width="55%" height={captionHeight} style={{ marginTop: theme.spacing.xs }} />
          </View>
          <Skeleton height={buttonBarHeight} radius={theme.radius.md} />
          <KeysSearchSkeleton />
        </SkeletonPulse>
      </View>
      <KeysCardSkeleton />
    </>
  );
}

/**
 * Checking+error branch; owns the volatile credential subscriptions and the
 * probe-retry latch so the screen root reads only the boolean error form.
 */
function CheckingErrorScreen({ createSheet }: { createSheet: React.ReactNode }) {
  const credentialError = useCredentialError();
  const credentialVerifying = useIsRevalidating();
  const verifyCredential = useCredentialStore((s) => s.verify);
  const retryInFlightRef = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (retryInFlightRef.current) return;
    // Retry-After gate lives in the handler: pulls bypass the button's gate.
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

  // Error cleared since the parent render: pending skeleton, not errorless ErrorState.
  if (!credentialError) {
    return (
      <>
        <Screen testID="keys-screen">
          <KeysPendingSkeleton />
        </Screen>
        {createSheet}
      </>
    );
  }
  return (
    <>
      <Screen
        testID="keys-screen"
        onRefresh={() => void retryCredential()}
        refreshing={busy}
        refreshDisabledUntil={credentialError.retryAfterUntil}
        refreshTitle={undefined}
      >
        <ScreenTitle title="API keys" />
        <ErrorState
          error={credentialError}
          onRetry={() => void retryCredential()}
          busy={busy}
          announceOnMount
        />
      </Screen>
      {createSheet}
    </>
  );
}

interface KeysListEmptyProps {
  /** First load paused offline (query fetchStatus) or device offline. */
  isPending: boolean;
  hasData: boolean;
  pausedFetch: boolean;
  isError: boolean;
  error: ApiError | null;
  retryBusy: boolean;
  filtering: boolean;
  filteredTitle: string;
  filteredBody: string;
  /** A retained successful read of zero keys (data present, page empty). */
  retainedEmpty: boolean;
  onRetry: () => void;
  onClearFilters: () => void;
  createAction: React.ReactNode;
}

/**
 * List empty component; owns `useIsOnline` so online flips re-render only
 * this branch, never the screen root.
 */
const KeysListEmpty = memo(function KeysListEmpty({
  isPending,
  hasData,
  pausedFetch,
  isError,
  error,
  retryBusy,
  filtering,
  filteredTitle,
  filteredBody,
  retainedEmpty,
  onRetry,
  onClearFilters,
  createAction,
}: KeysListEmptyProps) {
  const online = useIsOnline();
  if (isPending && !hasData && (pausedFetch || !online)) {
    return (
      <ErrorState
        error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
        onRetry={onRetry}
        busy={retryBusy}
        paused={pausedFetch}
        announceOnMount
      />
    );
  }
  if (isPending) return <KeysCardSkeleton />;
  if (isError && !hasData) {
    return (
      <ErrorState
        error={error ?? new ApiError({ kind: 'server', message: 'Keys did not load.' })}
        onRetry={onRetry}
        busy={retryBusy}
        paused={pausedFetch}
        announceOnMount
      />
    );
  }
  if (filtering) {
    return (
      <EmptyState
        compact
        title={filteredTitle}
        body={filteredBody}
        action={
          <Button label="Clear search and filters" variant="secondary" onPress={onClearFilters} />
        }
      />
    );
  }
  // Retained empty after a failed/offline refresh: say it may be stale.
  if (retainedEmpty && (isError || !online)) {
    return (
      <EmptyState
        title="No keys in the last read"
        // Offline never attempted a refresh, so it mustn't claim failure.
        body={
          isError
            ? 'The last successful read found no keys, but refreshing failed — this list may be out of date. Pull to refresh, or create a key if you need one now.'
            : 'You are offline. The last successful read found no keys, and this list may be out of date.'
        }
        action={createAction}
      />
    );
  }
  return (
    <EmptyState
      title="No API keys yet"
      body="Keys you create on openrouter.ai, or from this tab, appear here with their spend and limits. Creating one is the fastest way to scope a project to its own budget."
      action={createAction}
    />
  );
});

/**
 * Memoised header/footer: inline FlatList elements rebuilt these subtrees
 * on every root render (per search keystroke included).
 */
const KeysListHeader = memo(function KeysListHeader({
  dataUpdatedAt,
  error,
  uncappedCount,
  possiblyTruncated,
  isPending,
  onShowUncapped,
  showSort,
  sort,
  onSortChange,
}: {
  dataUpdatedAt: number;
  error: React.ComponentProps<typeof FreshnessNote>['error'];
  uncappedCount: number;
  possiblyTruncated: boolean;
  isPending: boolean;
  onShowUncapped: () => void;
  showSort: boolean;
  sort: KeySort;
  onSortChange: (sort: KeySort) => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.header}>
      {/* Rendered whenever a read landed; the note owns its own tick. */}
      {dataUpdatedAt > 0 ? (
        <FreshnessNote timestamp={dataUpdatedAt} suffix="" error={error} />
      ) : null}

      {uncappedCount > 0 && !isPending ? (
        <Pressable
          onPress={onShowUncapped}
          accessibilityRole="button"
          accessibilityLabel={`${uncappedCount}${possiblyTruncated ? '+' : ''} ${
            possiblyTruncated || uncappedCount !== 1 ? 'keys uncapped' : 'key uncapped'
          } — set a cap. Show uncapped keys`}
          style={({
            pressed,
            hovered,
            focused,
          }: {
            pressed: boolean;
            hovered?: boolean;
            focused?: boolean;
          }) => [
            styles.warningRow,
            // Header only: inset to the card text column.
            {
              minHeight: 44,
              borderRadius: theme.radius.sm,
              paddingHorizontal: theme.spacing.lg,
            },
            pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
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
          <Text
            variant="caption"
            tone="secondary"
            style={[styles.warningText, styles.headerWarningText]}
          >
            {`${uncappedCount}${possiblyTruncated ? '+' : ''} ${
              possiblyTruncated || uncappedCount !== 1 ? 'keys' : 'key'
            } uncapped — set a cap`}
          </Text>
          <Icon name="chevron" size={16} tone="tertiary" />
        </Pressable>
      ) : null}

      {possiblyTruncated && !isPending ? (
        <Notice
          tone="info"
          title="This may not be every key on the account"
          body="OpenRouter's key list is a single offset page with no documented size. This app asks for one page and assumes 100 rows, so an account with more keys than that shows only the first 100 here. openrouter.ai/settings/keys lists all of them."
        />
      ) : null}

      {/* Last, and in the scrolling header, so the pinned block stays short. */}
      {showSort ? (
        <Segmented
          options={SORT_OPTIONS}
          value={sort}
          onChange={onSortChange}
          accessibilityLabel="Sort keys by spend"
        />
      ) : null}
    </View>
  );
});

const KeysListFooter = memo(function KeysListFooter({
  hasVisible,
  spendUnreported,
  sort,
  onOpenSettings,
}: {
  hasVisible: boolean;
  /** Any loaded key's figure for the active sort is unreported: those keys
   *  sort last (never as $0), so the sort claim must say so. */
  spendUnreported: boolean;
  sort: KeySort;
  onOpenSettings: () => void;
}) {
  if (!hasVisible) return null;
  return (
    <View style={styles.footer}>
      <Text variant="caption" tone="tertiary">
        {[
          sort === 'today' ? 'Sorted by today’s spend.' : 'Sorted by total spend.',
          'Today is the current UTC day.',
          !spendUnreported
            ? null
            : sort === 'today'
              ? 'Keys whose spend today was not reported are listed last.'
              : 'Keys whose spend was not reported are listed last.',
          'Caps and limits are also managed at openrouter.ai/settings/keys.',
        ]
          .filter(Boolean)
          .join(' ')}
      </Text>
      <Button
        label="Open key settings"
        variant="secondary"
        size="sm"
        onPress={onOpenSettings}
        leading={<Icon name="external" size={14} />}
        style={{ alignSelf: 'flex-start' }}
      />
    </View>
  );
});

export default function KeysScreen() {
  const theme = useTheme();
  // Pinned block (non-scroll sibling) spends the leftover top inset;
  // the list's contentInsetAdjustmentBehavior="never" prevents double-pad.
  const screenInsets = useScreenInsets();
  const pinnedTopPadding = Math.max(0, screenInsets.edgeTop - screenInsets.top);
  const tier = useCredentialTier();
  const canManage = useCan('keys.manage');
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialHasProfile = useCredentialStore((s) => s.profile !== null);
  // Boolean form only: subscribing the error object / isRevalidating at the
  // root re-rendered the settled screen per foreground probe.
  const credentialHasError = useCredentialStore((s) => s.error !== null);
  const epoch = useCredentialEpoch();
  const warm = useTabWarm(7_000);
  const query = useApiKeys(tier, canManage && warm);
  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);
  const handleRefresh = useCallback(async () => {
    if (refreshInFlightRef.current || !canManage || !warm) return;
    // The server-named Retry-After wait gates every pull path that lands
    // here (the Screen pull, the list pull and the empty state's Try
    // again): re-firing `GET /keys` inside its named window earns a fresh
    // 429 with a new full deadline. The ErrorState button enforces the
    // same wait on its own; the pulls bypass it, so the gate lives here.
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) return;
    refreshInFlightRef.current = true;
    setManualRefreshing(true);
    try {
      await settleOrPaused(queryClient, [query.refetch()]);
    } finally {
      refreshInFlightRef.current = false;
      setManualRefreshing(false);
    }
  }, [queryClient, query, canManage, warm]);
  // No root useIsOnline/useWindowDimensions: nothing at the root consumes
  // them, and both re-rendered the whole list for nothing.
  const [creating, setCreating] = useState(false);
  // Create invoker for the Sheet's return-focus (both invokers share it;
  // header and empty-state CTA are never mounted together).
  const createInvokerRef = useRef<View>(null);
  // Stable sheet callbacks so the memoised sheet doesn't re-run per render.
  const handleCloseCreate = useCallback(() => setCreating(false), []);
  const openCreate = useCallback(() => setCreating(true), []);
  // Ref-backed stable retry: handleRefresh identity changes with the query.
  const refreshRef = useRef(handleRefresh);
  useEffect(() => {
    refreshRef.current = handleRefresh;
  });
  const stableRetry = useCallback(() => {
    void refreshRef.current();
  }, []);
  // Memoised empty-state Create CTA for the memoised empty branch.
  const createAction = useMemo(
    () => (
      <Button
        ref={createInvokerRef}
        label="Create key"
        onPress={openCreate}
        leading={<Icon name="add" size={16} />}
      />
    ),
    [openCreate]
  );
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<KeyFilter>('all');
  const [sort, setSort] = useState<KeySort>('total');
  // The start of the current UTC day, rolling over at midnight.
  const utcDayStartMs = useNowBucket('7d').getTime();
  const readAtMs = query.dataUpdatedAt;
  const deferredSearch = useDeferredValue(search);
  const needle = deferredSearch.trim().toLowerCase();

  // Search/filter are pinned above the list: refiltering from mid-scroll
  // must return to the top so first rows aren't stranded unseen.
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

  const handleSortChange = useCallback(
    (next: KeySort) => {
      setSort(next);
      scrollToTop();
    },
    [scrollToTop]
  );

  // Clearing search unmounts the focused clear button: refocus the input.
  const searchInputRef = useRef<TextInput>(null);
  const focusSearchForScreenReader = useCallback(() => {
    if (Platform.OS !== 'ios') return;
    const node = searchInputRef.current ? findNodeHandle(searchInputRef.current) : null;
    const target = node ?? searchInputRef.current;
    if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
  }, []);
  const focusSearchInput = useCallback(() => {
    searchInputRef.current?.focus();
    focusSearchForScreenReader();
  }, [focusSearchForScreenReader]);
  const clearSearch = useCallback(() => {
    setSearch('');
    scrollToTop();
    focusSearchInput();
  }, [scrollToTop, focusSearchInput]);
  // Button-driven clears: accessibility-focus only, without raising the
  // keyboard over the restored list (in-field clear keeps full focus()).
  const focusSearchInputForScreenReader = useCallback(() => {
    if (Platform.OS === 'ios') {
      focusSearchForScreenReader();
    } else if (Platform.OS === 'web') {
      // Pressed button unmounts in this commit: DOM-focus the search input
      // (preventScroll) instead of stranding focus on <body>.
      try {
        // Web DOM input accepts FocusOptions; RN's ref type doesn't declare it.
        (
          searchInputRef.current as unknown as {
            focus: (options?: { preventScroll?: boolean }) => void;
          } | null
        )?.focus({ preventScroll: true });
      } catch {
        announce('Search and filters cleared.');
      }
    } else {
      announce('Search and filters cleared.');
    }
  }, [focusSearchForScreenReader]);
  const clearFilters = useCallback(() => {
    setSearch('');
    setFilter('all');
    scrollToTop();
    focusSearchInputForScreenReader();
  }, [scrollToTop, focusSearchInputForScreenReader]);
  const showUncappedKeys = useCallback(() => {
    void haptics.selection();
    handleFilterChange('uncapped');
  }, [handleFilterChange]);
  const openKeySettings = useCallback(() => {
    void openExternalOrSay(KEYS_URL, announce, 'openrouter.ai/settings/keys');
  }, []);

  // Settled (deferred) search changes also land at the top; mount does not.
  const previousNeedleRef = useRef(needle);
  useEffect(() => {
    if (needle === previousNeedleRef.current) return;
    previousNeedleRef.current = needle;
    scrollToTop();
  }, [needle, scrollToTop]);

  const prevEpochRef = useRef(epoch);
  useEffect(() => {
    if (prevEpochRef.current === epoch) return;
    prevEpochRef.current = epoch;
    setSearch('');
    setFilter('all');
    setSort('total');
  }, [epoch]);

  const keys = useMemo(() => (query.data ? sortBySpend(query.data) : []), [query.data]);
  const possiblyTruncated = keys.length >= KEYS_PAGE_SIZE;

  const uncappedCount = useMemo(() => keys.filter((key) => !isKeyCapped(key)).length, [keys]);
  const disabledCount = useMemo(() => keys.filter((key) => key.disabled === true).length, [keys]);
  const filterCounts = useMemo<Record<KeyFilter, number>>(
    () => ({ all: keys.length, uncapped: uncappedCount, disabled: disabledCount }),
    [keys.length, uncappedCount, disabledCount]
  );

  // Server-reported sums only: unreported usage contributes nothing to a
  // sum, and the header omits the total rather than calling it zero.
  const spendUnreported = useMemo(
    () => keys.some((key) => key.usage === null || key.usage === undefined),
    [keys]
  );
  const totalSpend = useMemo(() => sumKeyUsage(keys), [keys]);
  const genuineZeroSpend = keys.length > 0 && keys.every((key) => key.usage === 0);

  // Headroom only when every eligible capped key reported remaining
  // (partial sums understate); "expired" judged as of the fetch time.
  const headroom = useMemo(
    () => summarizeKeyHeadroom(keys, query.dataUpdatedAt),
    [keys, query.dataUpdatedAt]
  );

  const sorted = useMemo(
    () =>
      sort === 'today' && query.data
        ? sortByTodaySpend(query.data, { readAtMs, utcDayStartMs })
        : keys,
    [sort, query.data, keys, readAtMs, utcDayStartMs]
  );
  const todayUnreported = useMemo(
    () => keys.some((key) => todaySpend(key, { readAtMs, utcDayStartMs }) === null),
    [keys, readAtMs, utcDayStartMs]
  );

  const visible = useMemo(() => {
    const filtered = sorted.filter((key) => {
      if (filter === 'uncapped') return !isKeyCapped(key);
      if (filter === 'disabled') return key.disabled === true;
      return true;
    });
    if (!needle) return filtered;
    // Raw name + sanitised label only (never displayName's fallback, which
    // would match searches inconsistently with the empty-state copy).
    return filtered.filter((key) =>
      `${key.name ?? ''} ${sanitiseLabelFallback(key.label) ?? ''}`.toLowerCase().includes(needle)
    );
  }, [sorted, filter, needle]);

  // Debounced settled-count announcement, applied filters/search only.
  useEffect(() => {
    if (query.isPending || query.isError) return;
    if (filter === 'all' && needle.length === 0) return;
    const id = setTimeout(() => {
      announce(
        `${visible.length} of ${keys.length}${possiblyTruncated ? '+' : ''} ${keys.length === 1 ? 'key' : 'keys'} shown`
      );
    }, 350);
    return () => clearTimeout(id);
  }, [
    visible.length,
    keys.length,
    filter,
    needle,
    query.isPending,
    query.isError,
    possiblyTruncated,
  ]);

  // Double-tap locks: set synchronously before push, cleared on refocus,
  // 1500ms failsafe, timers cleared on unmount.
  const isFocused = useIsFocused();
  const openKeyLockRef = useRef(false);
  const openKeyLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectLockRef = useRef(false);
  const connectLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!isFocused) return;
    openKeyLockRef.current = false;
    if (openKeyLockTimerRef.current) {
      clearTimeout(openKeyLockTimerRef.current);
      openKeyLockTimerRef.current = null;
    }
    connectLockRef.current = false;
    if (connectLockTimerRef.current) {
      clearTimeout(connectLockTimerRef.current);
      connectLockTimerRef.current = null;
    }
  }, [isFocused]);
  useEffect(
    () => () => {
      if (openKeyLockTimerRef.current) clearTimeout(openKeyLockTimerRef.current);
      if (connectLockTimerRef.current) clearTimeout(connectLockTimerRef.current);
    },
    []
  );
  const openKey = useCallback((hash: string) => {
    if (!hash) return;
    if (openKeyLockRef.current) return;
    openKeyLockRef.current = true;
    if (openKeyLockTimerRef.current) clearTimeout(openKeyLockTimerRef.current);
    openKeyLockTimerRef.current = setTimeout(() => {
      openKeyLockRef.current = false;
      openKeyLockTimerRef.current = null;
    }, 1500);
    router.push({ pathname: '/key/[hash]', params: { hash } });
  }, []);
  const openConnect = useCallback(() => {
    if (connectLockRef.current) return;
    connectLockRef.current = true;
    if (connectLockTimerRef.current) clearTimeout(connectLockTimerRef.current);
    connectLockTimerRef.current = setTimeout(() => {
      connectLockRef.current = false;
      connectLockTimerRef.current = null;
    }, 1500);
    router.push({ pathname: '/connect', params: { intent: 'management' } });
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

      const createdLabel = formatTimestamp(item.created_at);
      const spendValue = formatMoney(item.usage);
      // Capped but unreported: percent is null; say so instead of "— of cap".
      const capSpendUnreported = capped && summary.limitUsed === null;
      // Expiry chips spoken always; visual precedence in KeyRow matches
      // the detail screen.
      const expiry = expiryState(item.expires_at);
      const today = todaySpend(item, { readAtMs, utcDayStartMs });
      const accessibilityLabel = [
        title,
        item.disabled === true ? 'disabled' : null,
        expiry === 'expired' ? 'expired' : expiry === 'soon' ? 'expiring soon' : null,
        capSpendUnreported || item.usage === null || item.usage === undefined
          ? 'spend unreported'
          : `${spendValue} spent`,
        today === null ? 'today not reported' : `${formatMoney(today)} spent today`,
        capSpendUnreported
          ? null
          : capped
            ? `${capPercent} of a ${formatMoney(item.limit)} cap`
            : 'no spend cap',
        createdLabel === '—' ? null : `created ${createdLabel}`,
        // Hash-less rows: spoken label must carry the manage-at URL.
        manageable
          ? null
          : 'not manageable in this app — manage this key at openrouter.ai/settings/keys',
      ]
        .filter(Boolean)
        .join(', ');

      // Unnamed keys use the label as title; don't repeat it as subtitle.
      const nameBlank = !(item.name && item.name.trim().length > 0);
      const repeatsTitleAsLabel = nameBlank && !!(item.label && item.label.trim().length > 0);

      return (
        <KeyRow
          title={title}
          subtitle={
            manageable
              ? createdLabel === '—'
                ? (item.label ?? 'No label')
                : repeatsTitleAsLabel
                  ? createdLabel
                  : `${item.label ?? 'No label'} · ${createdLabel}`
              : 'Manage this key at openrouter.ai/settings/keys'
          }
          value={spendValue}
          today={today === null ? 'Today not reported' : `${formatMoney(today)} today`}
          // No percent detail here: meter caption below states it (spoken
          // label above still carries it).
          detail={capSpendUnreported ? 'spend unreported' : undefined}
          meterValue={summary.limitUsed}
          meterCaption={capped ? capMeterCaption(summary) : undefined}
          capped={capped}
          disabledKey={item.disabled === true}
          expired={expiry === 'expired'}
          expiringSoon={expiry === 'soon'}
          manageable={manageable}
          accessibilityLabel={accessibilityLabel}
          hash={manageable ? (item.hash as string) : null}
          onPress={openKey}
        />
      );
    },
    [openKey, readAtMs, utcDayStartMs]
  );

  // Create sheet mounted once outside every Screen branch, so a credential
  // flip mid-create swaps the screen behind it without unmounting the sheet.
  const createSheet = (
    <CreateKeySheet visible={creating} onClose={handleCloseCreate} invokerRef={createInvokerRef} />
  );

  // Checking+error must precede the pending skeleton (pending includes
  // this shape); the branch owns error/isRevalidating subscriptions.
  if (credentialStatus === 'checking' && !credentialHasProfile && credentialHasError) {
    return <CheckingErrorScreen createSheet={createSheet} />;
  }
  if (credentialPending) {
    return (
      <>
        <Screen
          testID="keys-screen"
          // Pull parity with the data branch: engage the spinner here;
          // handleRefresh no-ops until the tier resolves.
          onRefresh={() => {
            setManualRefreshing(true);
            void handleRefresh().finally(() => setManualRefreshing(false));
          }}
          refreshing={manualRefreshing || query.isFetching}
          refreshTitle={
            query.dataUpdatedAt > 0 ? formatLastUpdated(query.dataUpdatedAt) : undefined
          }
        >
          <KeysPendingSkeleton />
        </Screen>
        {createSheet}
      </>
    );
  }
  if (credentialStatus === 'disconnected' || credentialStatus === 'invalid') {
    return (
      <>
        <Screen testID="keys-screen">
          <ScreenTitle title="API keys" />
          <NoKeyState
            headline={
              credentialStatus === 'invalid'
                ? NO_KEY_HEADLINES.invalid
                : NO_KEY_HEADLINES.disconnected
            }
            copy={
              credentialStatus === 'invalid'
                ? 'OpenRouter did not accept the stored key. Connect a different Management key to manage keys.'
                : 'Connect an OpenRouter Management key to create, edit and delete API keys.'
            }
            primaryAction={<Button label="Connect a key" block onPress={openConnect} />}
          />
        </Screen>
        {createSheet}
      </>
    );
  }
  if (!canManage) {
    return (
      <>
        <Screen testID="keys-screen">
          <ScreenTitle title="API keys" />
          <ManagementGate capability="keys.manage" />
        </Screen>
        {createSheet}
      </>
    );
  }

  const headerSummaryParts: string[] = [];
  if (!query.isPending && !(query.isError && !query.data)) {
    headerSummaryParts.push(
      `${keys.length}${possiblyTruncated ? '+' : ''} ${keys.length === 1 ? 'key' : 'keys'}`
    );
    const plus = possiblyTruncated ? '+' : '';
    // Omit a saturated/non-finite total rather than formatting garbage.
    if (
      keys.length > 0 &&
      !spendUnreported &&
      Number.isFinite(totalSpend) &&
      Math.abs(totalSpend) < Number.MAX_VALUE
    ) {
      headerSummaryParts.push(
        genuineZeroSpend
          ? possiblyTruncated
            ? 'no spend yet in loaded keys'
            : 'no spend yet'
          : `${formatMoney(totalSpend)}${plus} spent`
      );
    }
    if (uncappedCount > 0) headerSummaryParts.push(`${uncappedCount}${plus} uncapped`);
    if (disabledCount > 0) headerSummaryParts.push(`${disabledCount}${plus} disabled`);
    if (headroom !== null) headerSummaryParts.push(`${formatMoney(headroom)}${plus} headroom`);
  }
  const headerSummary = headerSummaryParts.join(' · ');

  const filtering = filter !== 'all' || needle.length > 0;
  // Blocked first load (errored or paused-offline): must outrank the
  // pinned Create and loading caption.
  const firstLoadBlocked =
    query.data === undefined &&
    (query.isError || (query.isPending && query.fetchStatus === 'paused'));
  // Loaded-empty carries the sole CTA; first-load failure suppresses the
  // header Create so it can't outrank ErrorState retry.
  const showHeaderCreate = !(
    (!query.isPending && !(query.isError && !query.data) && !filtering && keys.length === 0) ||
    (query.isError && !query.data) ||
    firstLoadBlocked
  );
  // Qualify filtered-empty copy when the page may be truncated.
  const loadedQualifier = possiblyTruncated ? ' in the loaded keys' : '';
  const filteredTitle =
    needle.length > 0 && filter !== 'all'
      ? `No ${filter} keys match “${deferredSearch.trim()}”${loadedQualifier}`
      : needle.length > 0
        ? `No keys match “${deferredSearch.trim()}”${loadedQualifier}`
        : filter === 'uncapped'
          ? `No uncapped keys${loadedQualifier}`
          : `No disabled keys${loadedQualifier}`;
  const filteredBody =
    needle.length > 0
      ? filter !== 'all'
        ? `Search matches the key name and its redacted label, and this filter also applies.${possiblyTruncated ? ' Results cover the loaded keys only.' : ''}`
        : `Search matches the key name and its redacted label.${possiblyTruncated ? ' Results cover the loaded keys only.' : ''}`
      : possiblyTruncated
        ? 'Every loaded key is accounted for under this filter.'
        : 'Every key is accounted for under this filter.';

  // One refresh pair for both pull surfaces; the list control reads
  // Screen's deadline-retired state via ScreenRefreshControl inside Screen.
  const refreshTitle = query.dataUpdatedAt > 0 ? formatLastUpdated(query.dataUpdatedAt) : undefined;

  return (
    <>
      <Screen
        scroll={false}
        testID="keys-screen"
        onRefresh={() => void handleRefresh()}
        refreshing={manualRefreshing || (query.isRefetching && !query.isPending)}
        refreshDisabledUntil={
          (query.error ? (toApiError(query.error).retryAfterUntil ?? 0) : 0) || undefined
        }
        refreshTitle={refreshTitle}
      >
        {/* Pinned above the list, outside it: over up to 100 rows a create
          button inside the list header scrolls away with the title. The
          title leads the pinned block so the heading is the first stop in
          visual and VoiceOver order, ahead of the create control. */}
        <View
          testID="keys-pinned-create"
          style={[
            styles.pinnedCreate,
            {
              // Hairline edge: without it the tall pinned block crops
              // invisibly against the list.
              borderBottomWidth: theme.hairline,
              borderBottomColor: theme.colors.border,
              paddingTop: pinnedTopPadding + theme.spacing.sm,
            },
          ]}
        >
          <ScreenTitle
            title="API keys"
            caption={
              query.isPending
                ? firstLoadBlocked
                  ? 'Keys did not load'
                  : 'Loading keys…'
                : query.isError && !query.data
                  ? 'Keys did not load'
                  : headerSummary
            }
          />
          {showHeaderCreate ? (
            <Button
              ref={createInvokerRef}
              label="Create key"
              block
              onPress={() => setCreating(true)}
              leading={<Icon name="add" size={18} />}
              accessibilityHint="Opens a form that warns you the key is shown only once"
              testID="create-key-button"
            />
          ) : null}
          {/* Search/filters pinned with title/Create. While pending, reserve
            their bars (KeysSearchSkeleton); a blocked load reserves nothing. */}
          {keys.length === 0 && query.isPending && !firstLoadBlocked ? (
            <SkeletonPulse accessibilityLabel={null}>
              <KeysSearchSkeleton />
            </SkeletonPulse>
          ) : keys.length > 0 ? (
            <View style={{ gap: theme.spacing.md }}>
              <TextField
                variant="search"
                inputRef={searchInputRef}
                accessibilityLabel="Search keys by name or label"
                // 512 lossless (schema caps fields at 256 code points); slice
                // covers platforms ignoring maxLength.
                maxLength={512}
                value={search}
                onChangeText={(text) => setSearch(text.slice(0, 512))}
                placeholder="Search name or label"
                returnKeyType="search"
                onSubmitEditing={scrollToTop}
                onClear={clearSearch}
                clearAccessibilityLabel="Clear search"
                testID="keys-search"
              />
              <FilterPills
                value={filter}
                onChange={handleFilterChange}
                counts={filterCounts}
                truncated={possiblyTruncated}
              />
            </View>
          ) : null}
        </View>

        <FlatList
          ref={listRef}
          testID="keys-list"
          style={styles.flex}
          // Pinned block clears the inset; UIKit must not pad again.
          contentInsetAdjustmentBehavior="never"
          data={visible}
          // Index is the duplicate-safe tiebreaker for hash-less rows.
          keyExtractor={(item, index) =>
            item.hash ? item.hash : `${item.label ?? ''}|${item.created_at ?? ''}|${index}`
          }
          renderItem={renderItem}
          ItemSeparatorComponent={ItemSeparator}
          // No getItemLayout: capped/uncapped rows differ in height.
          initialNumToRender={6}
          maxToRenderPerBatch={5}
          windowSize={3}
          removeClippedSubviews
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <ScreenRefreshControl
              refreshing={manualRefreshing || (query.isRefetching && !query.isPending)}
              onRefresh={() => void handleRefresh()}
              title={refreshTitle}
            />
          }
          ListHeaderComponent={
            <KeysListHeader
              dataUpdatedAt={query.dataUpdatedAt}
              error={query.error ?? null}
              uncappedCount={uncappedCount}
              possiblyTruncated={possiblyTruncated}
              isPending={query.isPending}
              onShowUncapped={showUncappedKeys}
              showSort={keys.length > 0}
              sort={sort}
              onSortChange={handleSortChange}
            />
          }
          ListEmptyComponent={
            <KeysListEmpty
              isPending={query.isPending}
              hasData={query.data !== undefined}
              pausedFetch={query.fetchStatus === 'paused'}
              isError={query.isError}
              error={(query.error as ApiError | null) ?? null}
              // Paused is not busy (`paused` prop on ErrorState).
              retryBusy={query.isFetching || manualRefreshing}
              filtering={filtering}
              filteredTitle={filteredTitle}
              filteredBody={filteredBody}
              retainedEmpty={query.data !== undefined && keys.length === 0}
              onRetry={stableRetry}
              onClearFilters={clearFilters}
              createAction={createAction}
            />
          }
          ListFooterComponent={
            <KeysListFooter
              hasVisible={visible.length > 0}
              spendUnreported={sort === 'today' ? todayUnreported : spendUnreported}
              sort={sort}
              onOpenSettings={openKeySettings}
            />
          }
        />
      </Screen>
      {createSheet}
    </>
  );
}

function ItemSeparator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  meterRow: { marginTop: -4 },
  // flexBasis (not flex:1) so long labels wrap full-width; stretch so a
  // wrapped partner grows its sibling to the same height.
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch', gap: 12 },
  revealedKeyField: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    minHeight: 48,
  },
  revealedKeyTextWrap: { flex: 1, minWidth: 0, gap: Spacing.xs },
  sheetButton: { flexGrow: 1, flexShrink: 1, flexBasis: 112 },
  sheetButtonWide: { flexBasis: 168 },
  warningRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  warningText: { flexShrink: 1 },
  // Equal thirds; pill label wraps to two lines instead of ellipsising
  // the count at large type.
  filterRow: { flexDirection: 'row', gap: Spacing.sm },
  filterPill: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: Spacing.sm,
  },
  filterPillText: { textAlign: 'center' },
  filterPillSelected: { fontWeight: '700' },
  // 640 cap mirrors Screen's content cap (centred on tablet/web).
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
  // Grow caption so the trailing chevron sits at the row's end edge.
  headerWarningText: { flexGrow: 1 },
});
