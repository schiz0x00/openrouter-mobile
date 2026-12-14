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
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  useWindowDimensions,
  View,
  type TextInput,
} from 'react-native';

import { FreshnessNote } from '../../components/FreshnessNote';
import {
  CAP_MODE_OPTIONS,
  RESET_OPTIONS,
  RESET_TO_API,
  UNCAPPED_TERM,
  displayName,
  isKeyCapped,
  capMeterCaption,
  resetCaption,
  type CapMode,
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
  useScreenInsets,
} from '../../components/ui';
import { NO_KEY_HEADLINES } from '../../components/ui/States';
import { useQueryClient } from '@tanstack/react-query';
import {
  isAmbiguousCreateFailure,
  settleOrPaused,
  useApiKeys,
  useCreateApiKey,
} from '../../hooks/queries';
import { acquireScreenCaptureProtection } from '../../lib/screenCapture';
import { rememberCopiedSecret } from '../../lib/storage/clipboardSecret';
import { useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import { summarizeKeyHeadroom, summarizeKeyUsage } from '../../lib/analytics/summary';
import { KEYS_URL } from '../../lib/api/capabilities';
import { ApiError } from '../../lib/api/errors';
import type { ApiKey, CreatedApiKey } from '../../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../../lib/format/dates';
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

/**
 * Display-only line breaks for the revealed key. A ~73-char key in one
 * unbroken string does not reliably wrap at 360dp on native text layout, so
 * the reveal chunks it at 24 mono chars per line — short enough to fit a
 * 320dp sheet beside the show/hide button. The breaks are presentation only:
 * the Copy button always writes the raw `created.key`, never this string,
 * and the revealed text is non-selectable, so no pasted copy can ever carry
 * the separators (manual select-and-copy would bypass the clipboard
 * auto-clear registry; the button is the only clipboard exit).
 */
function chunkKeyForDisplay(key: string, chunkSize = 24): string {
  const chunks: string[] = [];
  for (let i = 0; i < key.length; i += chunkSize) chunks.push(key.slice(i, i + chunkSize));
  return chunks.join('\n');
}

/**
 * Chars per revealed line for the actual window/font scale, clamped [8, 24].
 * The old fixed 24 wrapped mid-chunk at fontScale >= ~1.3 (24 mono chars at
 * 13pt ≈ 0.6em each exceed the ~236dp a 360dp sheet leaves), corrupting the
 * hand-copy grouping exactly when copy failed. Available width subtracts the
 * real layout tokens from the sheet's capped width: sheet padding (lg x2),
 * outer Surface padding (md x2), inner field padding (md x2), the 36dp eye
 * button and the field gap (sm). `0.6 * fontSize` is the mono advance the
 * 24-char rule was sized from.
 */
function revealedChunkSize(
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
  const chrome = spacing.lg * 2 + spacing.md * 4 + 36 + spacing.sm;
  const charWidth = 0.6 * monoFontSize * scale;
  const fits = Math.floor(Math.max(0, sheetWidth - chrome) / charWidth);
  return Math.min(24, Math.max(8, fits));
}

/**
 * The one conditional disclosure for a copied key, spoken and shown alike —
 * a screen-reader user must never hear a stronger promise than a sighted
 * user reads. The auto-clear is compare-then-clear while the app runs: it
 * does not fire after the process dies, and on web the 60s timer has no
 * user activation, so web promises nothing and says to clear manually.
 * iOS syncs via Universal Clipboard; Android 12+ may flash a system
 * clipboard preview of the key (the pinned clipboard library cannot set
 * the sensitive flag that suppresses it — disclosed, not implied away).
 *
 * The auto-clear clause is the one shared claim `MoneyDisplay` uses in
 * `components/ui/Display` ("the clipboard clears automatically in about a
 * minute") — built once here and reused by both platform sentences below,
 * so the promise cannot drift into a divergent wording per platform. Only
 * the platform-specific extras are appended after it.
 */
const CLIPBOARD_AUTOCLEAR_CLAIM = 'the clipboard clears automatically in about a minute';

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

/**
 * Web-only permanently mounted polite live region (connect.tsx precedent):
 * RNW's `announceForAccessibility` is an empty stub, so web announcements
 * ride this sr-only node's text changes instead. Null on native, where
 * `announce()` speaks — one mechanism per platform, never both.
 */
function KeysLiveRegion({ message, testID }: { message: string; testID: string }) {
  if (Platform.OS !== 'web') return null;
  return (
    <Text accessibilityLiveRegion="polite" style={styles.srOnly} testID={testID}>
      {message}
    </Text>
  );
}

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
        valueTone="primary"
        trailing={
          disabledKey ? (
            <Chip label="Disabled" tone="danger" />
          ) : !capped ? (
            <Chip label={UNCAPPED_TERM} tone="neutral" />
          ) : null
        }
      />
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
          {/* Hidden from AT: the row's own label already states spend, percent
              and cap, so the meter's progressbar stop inside the row button
              would only repeat it. Matches the `Display` caption pattern. */}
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
    // No card chrome: a bordered, shadowed card identical to the tappable
    // twin invites a tap that does nothing. `plain` (no fill, border or
    // elevation) is visibly not a button; the subtitle carries the job.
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

function FilterPills({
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
  // Segmented's web radio pattern, ported (not imported: the pill track
  // design and dynamic count labels differ): one roving tab stop (the
  // selected pill), aria-checked, Arrow/Home/End/Space selection with focus
  // following, and a hover fill. Without this every pill was a tab stop,
  // Space scrolled the page, and RNW dropped `accessibilityState.selected`
  // so screen readers announced radios with no checked state.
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
            accessibilityState={{ selected }}
            accessibilityLabel={`${option.label}, ${counts[option.value]}${truncated ? '+' : ''} ${
              counts[option.value] === 1 ? 'key' : 'keys'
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
                // Unselected pills rest on borderStrong: plain `border` over
                // surfaceSunken was ~1.17-1.24:1, invisible in sunlight.
                borderColor: selected ? theme.colors.accent : theme.colors.borderStrong,
                backgroundColor: selected ? theme.colors.accentSubtle : theme.colors.surfaceSunken,
              },
              pressed
                ? { backgroundColor: theme.colors.surfacePressed }
                : hovered && !selected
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
              style={selected ? styles.filterPillSelected : undefined}
            >
              {option.label} · {counts[option.value]}
              {truncated ? '+' : ''}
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

/**
 * The create form's safe defaults. `capped` at $25 monthly is the app's own
 * advice, preselected so a user who only names the key can never mint an
 * unlimited credential by accident: an uncapped default must be impossible,
 * and the keys test pins both the mode and the amount.
 */
const DEFAULT_CAP_TEXT = '25';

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
function CreateKeySheet({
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
  const { width: windowWidth, fontScale } = useWindowDimensions();
  // Web speech: RNW's announceForAccessibility is an empty stub, so every
  // announcement here also sets the permanently mounted sr-only live region
  // below (outside the Sheet, so resetKey remounts cannot replace the node
  // mid-announcement). Native keeps announce() only — the region is null
  // there, so nothing double-speaks. Mirrors connect.tsx.
  const [liveMessage, setLiveMessage] = useState('');
  const say = useCallback((msg: string) => {
    setLiveMessage(msg);
    announce(msg);
  }, []);
  const chunkSize = revealedChunkSize(
    windowWidth,
    fontScale,
    theme.spacing,
    theme.type.mono.fontSize
  );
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
  const revealRef = useRef<any>(null);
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
  // Held through the shared ref-counted guard (`lib/screenCapture`), never
  // direct prevent/allow: the platform flag is device-wide, so a direct
  // `allowScreenCaptureAsync` here would clear `FLAG_SECURE` under any
  // stacked holder (the root money-route hold, the secure Sheet's own
  // engage). The connect.tsx toggleReveal pattern: `captureRequestedRef`
  // is set synchronously in `onSuccess` *before* the acquire await and the
  // release fn lives in `captureReleaseRef`, so an unmount landing inside
  // that await releases the moment the hold resolves instead of stranding
  // the block — or setting state on a gone sheet. `mountedRef` is the
  // synchronous half of the same guard.
  const mountedRef = useRef(true);
  const captureRequestedRef = useRef(false);
  const captureReleaseRef = useRef<(() => void) | null>(null);
  const releaseScreenCapture = useCallback(() => {
    captureRequestedRef.current = false;
    const release = captureReleaseRef.current;
    captureReleaseRef.current = null;
    release?.();
  }, []);
  // Unmount cleanup: registered from first mount, so it exists even while
  // `acquireScreenCaptureProtection()` is still in flight — it clears the
  // requested flag synchronously, and the await's continuation then
  // releases instead of storing.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  // Every form control is disabled while the POST (or the screen-capture
  // engage that precedes the reveal) is in flight: an edit landing then
  // would be silently discarded by the reveal, which restates only the
  // minted key — so a mid-flight cap/kind change could differ from the key
  // actually created while the form appeared to accept it.
  const formDisabled = createKey.isPending || revealPending;
  const canSubmit = name.trim().length > 0 && capError === null && !formDisabled;

  const resetForm = useCallback(() => {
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
    if (created) {
      say('This key is shown once. Use “I have saved it” to close.');
      return;
    }
    // The pending branch that lived here was dead code: while `dismissible`
    // is false the Sheet routes back to `onBlockedBack`, never here. That
    // prop (below) now carries the wait announcement; this handler only
    // serves the dismissible states.
    handleClose();
  }, [created, handleClose, say]);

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
        onError: (err) => {
          if (isAmbiguousCreateFailure(err as ApiError)) {
            say(
              'This key may already have been created. Close this sheet and check the key list before creating another.'
            );
          }
        },
        onSuccess: (result) => {
          setRevealPending(true);
          // Announce before the reveal renders: the form swaps for the
          // shown-once reveal in place, and a screen-reader user who pressed
          // Create would otherwise hear nothing about the key now on screen.
          say('Key created. It is shown once — it cannot be retrieved again.');
          void (async () => {
            let blocked = false;
            // Synchronous, before the await (connect's toggleReveal refs):
            // if this sheet unmounts while the engage is in flight, the
            // unmount cleanup clears the flag and the continuation below
            // releases the hold instead of storing it — no stranded
            // `FLAG_SECURE`, no state on a gone sheet.
            captureRequestedRef.current = true;
            try {
              const release = await acquireScreenCaptureProtection();
              if (!mountedRef.current || !captureRequestedRef.current) {
                release();
                return;
              }
              captureReleaseRef.current = release;
              blocked = true;
            } catch {
              blocked = false;
              captureRequestedRef.current = false;
            }
            if (!mountedRef.current) return;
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
  }, [canSubmit, capMode, createKey, expiry, name, parsedCap, reset, say]);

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
        // The registry is the sole owner of the compare-then-clear timer
        // (survives this sheet closing, sweeps on foreground, wiped on
        // disconnect) — no component-local duplicate.
        rememberCopiedSecret(created.key);
        say(copiedKeyDisclosure());
        setCopied(true);
        setCopyFailed(false);
        void haptics.light();
        if (copyTimer.current) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 2200);
      })
      .catch(() => {
        // The copy is the only exit for a key that is about to be shown for the
        // last time, so a swallowed failure is the worst possible outcome.
        say(
          'Copy failed. Reveal the key with the Show the key button, then read it above and copy it by hand before closing — it will not be shown again.'
        );
        setCopied(false);
        setCopyFailed(true);
      });
  }, [created, say]);

  const createError = createKey.error ? (createKey.error as ApiError) : null;

  return (
    <>
      <KeysLiveRegion message={liveMessage} testID="create-key-live-region" />
      <Sheet
        visible={visible}
        onRequestClose={handleClose}
        onBlockedBack={() => say('Please wait while your key is being created.')}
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
                ref={revealRef as never}
                variant="overline"
                tone="tertiary"
                accessibilityRole="header"
                accessibilityLabel="New key. Shown once — it cannot be retrieved again."
              >
                New key
              </Text>
              {/*
              The revealed key is a non-selectable, display-chunked Text —
              never a TextInput. A single-line field clipped most of a
              ~73-char key off-screen (no manual-copy fallback), and a
              selectable/editable field would let long-press Copy bypass
              `handleCopy` and its clipboard auto-clear registry entirely.
              Chunked lines make the whole key readable/transcribable by
              hand; the Copy button (raw key) is the only clipboard exit.
            */}
              <View
                style={[
                  styles.revealedKeyField,
                  {
                    // One tonal step against the sunken outer Surface, at house
                    // hairline weight but borderStrong so the edge survives
                    // the thinner stroke (plain `border` on `surface` folds).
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
                  {revealed ? (
                    <Text
                      variant="mono"
                      selectable={false}
                      testID="created-key-value"
                      accessibilityLabel={`The new API key: ${created.key}`}
                      accessibilityHint="Visible. Activate the Hide the key button to mask it again. Use Copy key to copy it."
                    >
                      {chunkKeyForDisplay(created.key, chunkSize)}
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
                  <Text variant="caption" tone="tertiary">
                    {revealed
                      ? 'Visible. Activate Hide the key to mask it again.'
                      : 'Hidden. Activate Show the key to read it.'}
                  </Text>
                </View>
                <IconButton
                  label={revealed ? 'Hide the key' : 'Show the key'}
                  size={36}
                  onPress={() => setRevealed((value) => !value)}
                >
                  <Icon name={revealed ? 'eye-off' : 'eye'} size={18} tone="tertiary" />
                </IconButton>
              </View>

              <Text variant="caption" tone="tertiary">
                {[
                  created.name ?? name,
                  formatTimestamp(created.created_at) === '—'
                    ? null
                    : formatTimestamp(created.created_at),
                  // The minted cap/reset restated from the server record:
                  // the form is disabled while the POST is in flight, so it
                  // cannot disagree, and the reveal confirms what was made.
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

              {/* Copy feedback and the capture warning stack independently: the
                screenshot caveat must stay up while the plaintext is up, not
                vanish behind the (2.2s or indefinite) copy result. */}
              {copyFailed ? (
                // The copy is the only exit this screen offers, so a failure is
                // not a quiet inconvenience — the user has to be told now, while
                // the key is still readable.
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
                {captureBlocked
                  ? 'Screen capture is blocked while this key is on screen.'
                  : Platform.OS === 'web'
                    ? 'On web, screenshots are not blocked — save this key somewhere private.'
                    : 'Screen capture could not be blocked on this device — save this key somewhere private.'}
              </Text>
            </Surface>
          </View>
        ) : (
          <View style={{ gap: theme.spacing.lg }}>
            <Notice
              tone="warning"
              title="You will only see this key once"
              body="OpenRouter returns the raw key exactly once, at the moment it is created. This app shows it on this screen and does not save it to this device — not in the keychain, not on disk, not in a log. If you copy it, the app holds it in memory only for up to about a minute solely to clear the clipboard, then discards it. If you lose it, you must delete the key and create another."
            />

            <TextField
              label="Name"
              disabled={formDisabled}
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
                disabled={formDisabled}
                value={capMode}
                onChange={(next) => {
                  setCapMode(next);
                  if (next === 'uncapped') say('Warning: This key can spend the entire balance');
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
                disabled={formDisabled}
                hint="Caps how much of your OpenRouter credits this key can spend before OpenRouter starts rejecting it. Leave uncapped only if the key's blast radius is genuinely bounded elsewhere."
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
                footer={
                  // Always-mounted slot at caption height (PreviousWindowNote
                  // precedent): the exact-figure echo appears/disappears with
                  // parse validity without shifting Reset/Save mid-typing.
                  <Text
                    variant="caption"
                    tone="tertiary"
                    style={{ minHeight: theme.type.caption.lineHeight }}
                  >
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
                After expiry the key stops working. Expiry cannot be changed once the key is
                created.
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
            {/* No generic ErrorState under the ambiguous-create Notice: its
              "try again" remedy would directly contradict the check-the-list
              instruction above and risk a duplicate live key. */}
            {createError && !isAmbiguousCreateFailure(createError) ? (
              <ErrorState error={createError} compact />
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

/* --------------------------------------------------------------- screen -- */

function KeysCardSkeleton() {
  const theme = useTheme();
  return (
    <SkeletonPulse style={{ gap: theme.spacing.md }}>
      {[0, 1, 2].map((i) => (
        <Surface key={i} level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.sm }}>
          <Skeleton width="55%" height={theme.type.body.lineHeight} />
          <Skeleton width="40%" height={theme.type.caption.lineHeight} />
          <Skeleton width="100%" height={8} radius={theme.radius.pill} />
        </Surface>
      ))}
    </SkeletonPulse>
  );
}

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
  const credentialError = useCredentialError();
  const credentialHasProfile = useCredentialStore((s) => s.profile !== null);
  const credentialVerifying = useIsRevalidating();
  const verifyCredential = useCredentialStore((s) => s.verify);
  // Web speech via a permanently mounted live region in every branch below;
  // native rides announce() only (connect.tsx precedent).
  const [liveMessage, setLiveMessage] = useState('');
  const say = useCallback((msg: string) => {
    setLiveMessage(msg);
    announce(msg);
  }, []);
  // Checking-state probe retry latch (Overview/Usage precedent): the store's
  // isRevalidating only covers probes against a connected credential, so a
  // retry from checking+error showed no busy state for up to its full probe.
  const credentialRetryInFlightRef = useRef(false);
  const [credentialRetrying, setCredentialRetrying] = useState(false);
  const retryCredential = useCallback(async () => {
    if (credentialRetryInFlightRef.current) return;
    credentialRetryInFlightRef.current = true;
    setCredentialRetrying(true);
    try {
      await verifyCredential();
    } finally {
      credentialRetryInFlightRef.current = false;
      setCredentialRetrying(false);
    }
  }, [verifyCredential]);
  const credentialBusy = credentialRetrying || credentialVerifying;
  const epoch = useCredentialEpoch();
  const warm = useTabWarm(7_000);
  const query = useApiKeys(tier, canManage && warm);
  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);
  const handleRefresh = useCallback(async () => {
    if (refreshInFlightRef.current || !canManage || !warm) return;
    refreshInFlightRef.current = true;
    setManualRefreshing(true);
    try {
      await settleOrPaused(queryClient, [query.refetch()]);
    } finally {
      refreshInFlightRef.current = false;
      setManualRefreshing(false);
    }
  }, [queryClient, query, canManage, warm]);
  const online = useIsOnline();
  const [creating, setCreating] = useState(false);
  // The Create invoker, held for the create Sheet's return-focus on
  // dismiss (both invokers share it — the header button and the
  // loaded-empty CTA are never mounted together: the header is
  // suppressed exactly when the empty state carries the sole CTA).
  const createInvokerRef = useRef<View>(null);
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

  // Clearing search unmounts the focused clear IconButton (it only exists
  // while the query is non-empty), so focus must land back on the input —
  // Models precedent, both clears below.
  const searchInputRef = useRef<TextInput>(null);
  const focusSearchInput = useCallback(() => {
    searchInputRef.current?.focus();
    if (Platform.OS === 'ios') {
      const node = searchInputRef.current ? findNodeHandle(searchInputRef.current) : null;
      if ((node ?? searchInputRef.current) != null)
        AccessibilityInfo.setAccessibilityFocus((node ?? searchInputRef.current) as never);
    }
  }, []);
  const clearSearch = useCallback(() => {
    setSearch('');
    scrollToTop();
    focusSearchInput();
  }, [scrollToTop, focusSearchInput]);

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
  }, [epoch]);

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

  // Aggregate headroom across capped keys (`summarizeKeyHeadroom` in
  // lib/analytics): summed from the server's own `limit_remaining` figures
  // only, and only when *every* eligible capped key reported one — a partial
  // sum would understate the headroom while looking exact. "Expired" is
  // judged as of the data's own timestamp, not a render-time clock read:
  // the figure describes the page as fetched.
  const headroom = useMemo(
    () => summarizeKeyHeadroom(keys, query.dataUpdatedAt),
    [keys, query.dataUpdatedAt]
  );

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
      say(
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
    say,
  ]);

  // Double-tap guards (Models precedent): on a slow device the first tap's
  // transition can lag well past 600ms, so a timestamp window either lets
  // the duplicate stack anyway or blocks a deliberate re-tap after coming
  // back. Each lock is set synchronously before its push, cleared when
  // this tab regains focus (the user has returned, so a new tap is
  // deliberate), and failsafes on a 1500ms timeout in case the push never
  // navigates. Timers are cleared on unmount so none outlives the screen.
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
      // Capped with neither `limit_remaining` nor `usage` reported: the
      // percent is `null`, and `formatPercent(null)` would paint a bare
      // `— of cap` / `— of a $50 cap`. The honest statement is that the
      // spend itself is unreported (carried once, by the cap segment).
      const capSpendUnreported = capped && summary.limitUsed === null;
      const accessibilityLabel = [
        title,
        item.disabled === true ? 'disabled' : null,
        capSpendUnreported || item.usage === null || item.usage === undefined
          ? 'spend unreported'
          : `${spendValue} spent`,
        capSpendUnreported
          ? null
          : capped
            ? `${capPercent} of a ${formatMoney(item.limit)} cap`
            : 'no spend cap',
        createdLabel === '—' ? null : `created ${createdLabel}`,
        manageable ? null : 'not manageable in this app',
      ]
        .filter(Boolean)
        .join(', ');

      return (
        <KeyRow
          title={title}
          subtitle={
            manageable
              ? createdLabel === '—'
                ? (item.label ?? 'No label')
                : `${item.label ?? 'No label'} · ${createdLabel}`
              : 'Manage this key at openrouter.ai/settings/keys'
          }
          value={spendValue}
          detail={
            capSpendUnreported ? 'spend unreported' : capped ? `${capPercent} of cap` : undefined
          }
          meterValue={summary.limitUsed}
          meterCaption={capped ? capMeterCaption(summary) : undefined}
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

  // THE create sheet is mounted once, as a sibling outside every Screen
  // branch below (same fragment position in each return), so a credential
  // verdict flipping mid-create/mid-reveal — a foreground verify finding the
  // key revoked — swaps the screen behind it without unmounting the sheet:
  // the in-flight POST still delivers its secret, the reveal stays on
  // screen, and the capture block stays owned by a live component.
  const createSheet = (
    <CreateKeySheet
      visible={creating}
      onClose={() => setCreating(false)}
      invokerRef={createInvokerRef}
    />
  );

  // Probe failed with nothing persisted. The pending selector includes
  // the settled checking+error shape (checking with no profile), so this
  // raw-triple branch is checked BEFORE the pending skeleton branch below
  // — that ordering is what renders this ErrorState instead of a skeleton
  // forever; busy during retries is carried by `credentialBusy`
  // (isRevalidating plus the retry latch).
  if (credentialStatus === 'checking' && !credentialHasProfile && credentialError) {
    return (
      <>
        <Screen
          testID="keys-screen"
          onRefresh={() => void retryCredential()}
          refreshing={credentialBusy}
          refreshTitle={undefined}
        >
          <ScreenTitle title="API keys" />
          <ErrorState
            error={credentialError}
            onRetry={() => void retryCredential()}
            busy={credentialBusy}
          />
        </Screen>
        <KeysLiveRegion message={liveMessage} testID="keys-live-region" />
        {createSheet}
      </>
    );
  }
  if (credentialPending) {
    return (
      <>
        <Screen testID="keys-screen">
          <ScreenTitle title="API keys" />
          <KeysCardSkeleton />
        </Screen>
        <KeysLiveRegion message={liveMessage} testID="keys-live-region" />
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
        <KeysLiveRegion message={liveMessage} testID="keys-live-region" />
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
        <KeysLiveRegion message={liveMessage} testID="keys-live-region" />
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
    if (keys.length > 0 && !spendUnreported) {
      headerSummaryParts.push(
        genuineZeroSpend ? 'no spend yet' : `${formatMoney(totalSpend)}${plus} spent`
      );
    }
    if (uncappedCount > 0) headerSummaryParts.push(`${uncappedCount}${plus} uncapped`);
    if (disabledCount > 0) headerSummaryParts.push(`${disabledCount}${plus} disabled`);
    if (headroom !== null) headerSummaryParts.push(`${formatMoney(headroom)}${plus} headroom`);
  }
  const headerSummary = headerSummaryParts.join(' · ');

  const filtering = filter !== 'all' || needle.length > 0;
  // Loaded-empty: the EmptyState below carries the sole primary CTA. A
  // first-load failure likewise suppresses it: the pinned full-width Create
  // would outrank the ErrorState's retry, the only action that fixes the
  // state. Retained-data refetch errors keep Create (keys exist).
  const showHeaderCreate = !(
    (!query.isPending && !(query.isError && !query.data) && !filtering && keys.length === 0) ||
    (query.isError && !query.data)
  );

  return (
    <>
      <Screen
        scroll={false}
        testID="keys-screen"
        onRefresh={() => void handleRefresh()}
        refreshing={manualRefreshing || (query.isRefetching && !query.isPending)}
        refreshTitle={query.dataUpdatedAt > 0 ? formatLastUpdated(query.dataUpdatedAt) : undefined}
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
              ref={createInvokerRef}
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
                inputRef={searchInputRef}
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
          initialNumToRender={6}
          maxToRenderPerBatch={5}
          windowSize={3}
          removeClippedSubviews
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={manualRefreshing || (query.isRefetching && !query.isPending)}
              onRefresh={() => void handleRefresh()}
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
                    // Permanent radius: the pressed fill must not paint a
                    // square slab while the focus outline is rounded.
                    { minHeight: 44, borderRadius: theme.radius.sm },
                    pressed
                      ? { backgroundColor: theme.colors.surfacePressed }
                      : hovered
                        ? { backgroundColor: theme.colors.surfacePressed }
                        : null,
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

              {possiblyTruncated && !query.isPending ? (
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
                onRetry={() => void handleRefresh()}
                busy={query.isFetching || manualRefreshing || query.fetchStatus === 'paused'}
              />
            ) : query.isPending ? (
              <KeysCardSkeleton />
            ) : query.isError && !query.data ? (
              <ErrorState
                error={query.error as ApiError}
                onRetry={() => void handleRefresh()}
                busy={query.isFetching || manualRefreshing || query.fetchStatus === 'paused'}
              />
            ) : filtering ? (
              <EmptyState
                compact
                title={
                  needle.length > 0 && filter !== 'all'
                    ? `No ${filter} keys match “${deferredSearch.trim()}”`
                    : needle.length > 0
                      ? `No keys match “${deferredSearch.trim()}”`
                      : filter === 'uncapped'
                        ? 'No uncapped keys'
                        : 'No disabled keys'
                }
                body={
                  needle.length > 0
                    ? filter !== 'all'
                      ? 'Search matches the key name and its redacted label, and this filter also applies.'
                      : 'Search matches the key name and its redacted label.'
                    : possiblyTruncated
                      ? 'Every loaded key is accounted for under this filter.'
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
                      focusSearchInput();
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
                    ref={createInvokerRef}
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
                  onPress={() =>
                    void openExternalOrSay(KEYS_URL, say, 'openrouter.ai/settings/keys')
                  }
                  leading={<Icon name="external" size={14} />}
                  style={{ alignSelf: 'flex-start' }}
                />
              </View>
            ) : null
          }
        />
      </Screen>
      <KeysLiveRegion message={liveMessage} testID="keys-live-region" />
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
  // `flexWrap` plus an explicit basis (rather than `flex: 1`, whose basis is
  // 0% and therefore never wraps) so a long label gets a full-width button on
  // a 320pt phone instead of an ellipsised one.
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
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
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  filterPill: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.md },
  filterPillSelected: { fontWeight: '700' },
  pressedPill: {},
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
  // Visually hidden but in the accessibility tree (never display:none): the
  // web polite live region's clipped box, mirroring ui/TextField.
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    left: -9999,
    top: 0,
    opacity: 0,
    overflow: 'hidden',
  },
});
