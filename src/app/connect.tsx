/**
 * Connect — credential entry. A key is probed against `GET /api/v1/key`
 * (`useCredentialStore.connect`) before it is stored anywhere, so a failed
 * probe costs only a retry.
 *
 * Task-first: verdict, paste field and Connect come first. The key-type
 * rows below only change guidance — the server decides the tier from the
 * pasted key, so they are buttons, not radios. `intent: 'management'`
 * arrivals open on management guidance. Paste-a-key is the only path:
 * OAuth PKCE needs a verified callback domain this build lacks.
 */

import { useOpenExternal } from '../lib/external';
import {
  clearCopiedSecretNow,
  rememberCopiedSecretSecondary,
} from '../lib/storage/clipboardSecret';
import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { acquireScreenCaptureProtection, hasCaptureProtectionGap } from '../lib/screenCapture';
import { Icon } from '../components/ui/Icon';
import {
  announce,
  Button,
  Chip,
  Disclosure,
  ErrorState,
  ListRow,
  RowGroup,
  Screen,
  Section,
  Sheet,
  SectionHeader,
  Surface,
  Text,
  TextField,
} from '../components/ui';
import { ApiError, retryAfterRemainingMs, toApiError } from '../lib/api/errors';
import { KEYS_URL, MANAGEMENT_KEYS_URL } from '../lib/api/capabilities';
import {
  isEphemeralStorage,
  looksLikeOpenRouterKey,
  type CredentialTier,
} from '../lib/storage/vault';
import { formatWaitDurationSpelled } from '../lib/format/dates';
import { useDisplayFontScale } from '../components/ui/useDisplayFontScale';
import { useRetryWaiting } from '../hooks/useRetryWaiting';
import { CLIPBOARD_CLEAR_ERROR_MESSAGE, useCredentialStore } from '../state/credential';
import { haptics, useTheme } from '../theme/ThemeProvider';

interface TierCopy {
  title: string;
  verdict: string;
  summary: string;
  unlocks: string;
  cannot: string;
  nextWhenNoBack: string;
}

const TIER_COPY: Record<CredentialTier, TierCopy> = {
  regular: {
    title: 'Regular inference key',
    verdict: 'An inference key for completions and this key’s usage.',
    summary: 'Runs completions; reads this key’s usage, limits and the catalog.',
    unlocks:
      'On OpenRouter it runs completions; here it reads your own key usage and limits, the model catalog, and one generation by id.',
    cannot:
      'Cannot read the account balance, the 30-day activity rollup, analytics, the list of keys on the account, or the organization member list, and cannot manage BYOK provider credentials, workspace budgets or guardrails. Those are Management-key surfaces.',
    nextWhenNoBack: 'Next: browse the model catalog.',
  },
  management: {
    title: 'Management key',
    verdict: 'Management: balance, analytics and key control — no completions.',
    summary: 'Reads balance and analytics; manages keys. Cannot run completions.',
    unlocks:
      'Reads the account balance, the 30-day activity rollup, and the full analytics query engine; manages API keys (create, edit and delete), BYOK provider credentials, workspace budgets and guardrails; reads the organization member list.',
    cannot: 'Cannot run inference — a Management key is rejected by /chat/completions.',
    nextWhenNoBack: 'Next: see your balance and analytics on Overview.',
  },
};

const NEXT_WHEN_BACK = 'Head back to pick up where you left off.';

/** Warns before entry, shown only while management guidance is on screen —
 *  reserving it on the regular path left a blank band above the field. */
const MANAGEMENT_CONSEQUENCE =
  'A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it.';
/** Notice texts, shared by the visual notice and the announcements. */
const FORMAT_WARNING =
  'This does not look like an OpenRouter key. You can still try — OpenRouter has the final say.';
const KEYBOARD_WARNING = 'While shown, your keyboard app can also see what you type.';
const CAPTURE_AND_KEYBOARD_WARNING =
  'Screen-capture protection is unavailable, so this key can be captured while shown. Your keyboard app can also see what you type.';
/** Revealed + off-pattern, shortened to fit the same three-line footer slot. */
const FORMAT_AND_KEYBOARD_WARNING =
  'This does not look like an OpenRouter key. You can still try. While shown, your keyboard app can also see what you type.';
/** Non-warning footer lines: on web the key is held in memory only, so
 *  "saved/stored" must not be promised there. */
const EMPTY_HINT_STORED = 'The key is checked against OpenRouter before it is saved.';
const EMPTY_HINT_EPHEMERAL =
  'The key is checked against OpenRouter before it is held for this browsing session.';
const LOOKS_VALID_STORED = 'Looks like an OpenRouter key. It will be verified before it is stored.';
const LOOKS_VALID_EPHEMERAL =
  'Looks like an OpenRouter key. It will be verified before it is held for this browsing session.';
const SECRET_MAX_LENGTH = 512;
const CAPTURE_UNAVAILABLE =
  'Screen-capture protection is unavailable, so this key can be captured while shown.';

/** One normalization for every path: strip all whitespace (a key copied
 *  from email/wrapped text carries stray breaks the server would reject). */
function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, '');
}

/** Register a stripped, capped secret for clipboard auto-clear/wipe cover. */
function registerCopiedSecret(raw: string): void {
  const value = stripWhitespace(raw).slice(0, SECRET_MAX_LENGTH);
  if (value) rememberCopiedSecretSecondary(value);
}

/** Caption line height at the user's font scale — the unit reserved
 *  notice slots are sized in. Uses the shared font-scale subscription,
 *  not window dimensions, so keyboard/resize ticks don't re-render the root. */
function useCaptionMetrics(): { fontScale: number; scaledLineHeight: number } {
  const theme = useTheme();
  const fontScale = useDisplayFontScale();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return { fontScale: scale, scaledLineHeight: theme.type.caption.lineHeight * scale };
}

/** Wrapped lines at 360dp (~47 caption chars/line at 1x), scaled by font
 *  scale. Over-reserving on wider phones is the safe direction;
 *  `ReservedNoticeRow` also grows to the measured count. */
function reservedCaptionLines(text: string, fontScale: number): number {
  const baseLines = Math.max(1, Math.ceil(text.length / 47));
  return Math.max(1, Math.ceil(baseLines * fontScale));
}

/**
 * Clear the clipboard only while it still holds this paste — the current
 * field value or the first-pasted one (paste-then-edit leaves the first
 * paste on the clipboard). A value actually found is (re-)registered for
 * sweep/wipe cover; a mismatch registers nothing over the user's copy.
 */
async function clearPastedKeyFromClipboard(
  secret: string,
  firstPastedSecret?: string
): Promise<void> {
  const trimmed = stripWhitespace(secret);
  const firstPasted = stripWhitespace(firstPastedSecret ?? '');
  if (!trimmed && !firstPasted) return;
  try {
    const current = stripWhitespace(await Clipboard.getStringAsync());
    const matched =
      (trimmed && current === trimmed ? trimmed : null) ??
      (firstPasted && current === firstPasted ? firstPasted : null);
    if (matched) {
      await Clipboard.setStringAsync('');
      registerCopiedSecret(matched);
    }
  } catch {
    // Best effort: keep sweep/wipe cover for the likeliest clipboard value.
    registerCopiedSecret(firstPasted || trimmed);
  }
}
/** One line at 360dp so Connect clears the keyboard on small phones. */
const DESTINATION_DISCLOSURE = 'Only to openrouter.ai to verify; stored here.';
/** Web form: no device keychain exists, so "stored here" would overpromise. */
const DESTINATION_DISCLOSURE_EPHEMERAL =
  'Only to openrouter.ai to verify; stored only in memory for this browsing session — any script on this origin could read it.';

const TIER_ORDER: CredentialTier[] = ['regular', 'management'];

interface BeforeRemoveEventLike {
  preventDefault: () => void;
  data: { action: unknown };
}
interface NavigationLike {
  addListener?: (
    event: 'beforeRemove',
    handler: (event: BeforeRemoveEventLike) => void
  ) => () => void;
  dispatch?: (action: never) => void;
}

export default function ConnectScreen() {
  const theme = useTheme();

  const connect = useCredentialStore((s) => s.connect);
  const clearError = useCredentialStore((s) => s.clearError);
  // Reactive: a late-hydrating profile must still surface the replacement notice.
  const profile = useCredentialStore((s) => s.profile);
  const hydrated = useCredentialStore((s) => s.hydrated);
  // Web holds the key in memory only — wording must not promise device storage.
  const ephemeral = isEphemeralStorage();
  const storedKeyWarning = ephemeral
    ? 'A key is already stored for this browsing session — connecting another replaces it.'
    : 'A key is already stored on this device — connecting another replaces it.';
  const connectButtonHint = ephemeral
    ? 'Verifies the key with OpenRouter and saves it only in memory for this browsing session'
    : 'Verifies the key with OpenRouter and saves it to this device';

  const params = useLocalSearchParams<{ intent?: string | string[] }>();
  const navigation = useNavigation?.() as unknown as NavigationLike | null | undefined;
  const [secret, setSecret] = useState('');
  const [revealed, setRevealed] = useState(false);
  // True only while shown after capture protection failed to engage.
  const [captureBlocked, setCaptureBlocked] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [confirmingBusy, setConfirmingBusy] = useState(false);
  const pendingRemoveActionRef = useRef<unknown>(null);
  const discardAllowedRef = useRef(false);
  // `returnFocus` target for the back-guard sheets, which system back raises
  // (no button press): dismissal returns focus to Connect.
  const connectInvokerRef = useRef<View>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const pasteSeqRef = useRef(0);
  // Synchronous mirror of the field value for paste detection and clipboard backstops.
  const secretRef = useRef('');
  // First pasted value: the clipboard still holds it after a later edit, so
  // the field value alone can never match-and-clear it on discard.
  const firstPastedSecretRef = useRef('');
  // `announce()` covers every platform (incl. the web live region); no local region.
  const say = useCallback((msg: string) => {
    announce(msg);
  }, []);
  // Arrival intent (`intent=management` from management-gated screens):
  // validated and frozen at mount — later presses never move the recommendation.
  const [arrivalTier] = useState<CredentialTier>(() => {
    const raw = Array.isArray(params.intent) ? params.intent[0] : params.intent;
    return raw === 'management' || raw === 'regular' ? raw : 'regular';
  });
  // Guidance shown; starts on the arrival tier. Explanatory copy only —
  // `onConnect` submits the pasted key and the server decides the tier.
  const [guidanceTier, setGuidanceTier] = useState<CredentialTier>(arrivalTier);
  // Seeded from any store error at mount (not only `invalid`) and shown once;
  // the effect below clears it from the store except the retained cases.
  const [error, setErrorState] = useState<ApiError | null>(
    () => useCredentialStore.getState().error
  );
  // Synchronous error mirror (written via `setError` only) so `onConnect`
  // keeps a stable identity across keystrokes.
  const errorRef = useRef<ApiError | null>(error);
  const setError: React.Dispatch<React.SetStateAction<ApiError | null>> = useCallback((next) => {
    const value = typeof next === 'function' ? next(errorRef.current) : next;
    errorRef.current = value;
    setErrorState(value);
  }, []);
  const seededErrorRef = useRef(error);
  // A Retry-After deadline gates Connect itself, not just its button.
  // Ticking lives in `ConnectButton` so per-second wakes don't re-render
  // this root mid-edit; `onConnect` re-reads the deadline fresh.
  useEffect(() => {
    // Not cleared here: the clipboard-clear error (its retry lives on
    // Settings) and an active Retry-After wait (other surfaces gate on the
    // store error). Clearing either on mount disarmed those surfaces.
    if (
      seededErrorRef.current &&
      seededErrorRef.current.message !== CLIPBOARD_CLEAR_ERROR_MESSAGE &&
      retryAfterRemainingMs(seededErrorRef.current) <= 0
    ) {
      clearError();
    }
  }, [clearError]);
  const [connectedTier, setConnectedTier] = useState<CredentialTier | null>(null);
  // autoFocus only on a genuine first run: hydrated, disconnected, epoch 0
  // (a disconnect also leaves profile null but bumps the epoch). Frozen at mount.
  const [isFirstRun] = useState(() => {
    const s = useCredentialStore.getState();
    return s.profile === null && s.status === 'disconnected' && s.epoch === 0 && s.hydrated;
  });
  // Ref to the inner 'Connected' heading: iOS focus lands on that node alone.
  const successRef = useRef<React.ComponentRef<typeof Text>>(null);
  const successAnnouncedRef = useRef(false);
  // Once per success: iOS moves focus to the heading, other platforms announce.
  useEffect(() => {
    if (!connectedTier || successAnnouncedRef.current) return;
    successAnnouncedRef.current = true;
    if (Platform.OS === 'ios') {
      const node = successRef.current ? findNodeHandle(successRef.current) : null;
      const target = node ?? successRef.current;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else {
      announce(`Connected — ${TIER_COPY[connectedTier].title}`);
      if (Platform.OS === 'web') {
        // Form unmounted: land focus on the heading instead of <body>.
        const el = successRef.current as unknown as { focus?: () => void } | null;
        el?.focus?.();
      }
    }
  }, [connectedTier]);

  // Announce when late hydration materialises the replacement warning above
  // wherever focus is. Seeded with the mount profile, so a key already
  // present isn't announced; own-connect arrivals are skipped via busy/success.
  const prevProfileRef = useRef(profile);
  useEffect(() => {
    const previousProfile = prevProfileRef.current;
    prevProfileRef.current = profile;
    if (previousProfile === null && profile !== null && !busyRef.current && !connectedTier) {
      say(storedKeyWarning);
    }
  }, [profile, say, storedKeyWarning, connectedTier]);

  // The pasted secret lives only while this form is mounted; clear it on exit.
  // Capture protection uses the shared refcounted guard (the platform flag
  // is device-wide): the release is stored in a ref requested before the
  // await, so unmounting mid-engage still releases when it lands.
  const mountedRef = useRef(true);
  const captureRequestedRef = useRef(false);
  const captureReleaseRef = useRef<(() => void) | null>(null);
  const releaseCapture = useCallback(() => {
    captureRequestedRef.current = false;
    captureReleaseRef.current?.();
    captureReleaseRef.current = null;
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      releaseCapture();
      // Backstop: cover the typed value once the field leaves the screen.
      registerCopiedSecret(secretRef.current);
      secretRef.current = '';
      setSecret('');
    };
  }, [releaseCapture]);

  const revealInFlightRef = useRef(false);
  const toggleReveal = useCallback(async () => {
    if (revealInFlightRef.current) return;
    const next = !revealed;
    revealInFlightRef.current = true;
    try {
      if (next) {
        captureRequestedRef.current = true;
        try {
          const release = await acquireScreenCaptureProtection();
          if (!mountedRef.current || !captureRequestedRef.current) {
            release();
            return;
          }
          captureReleaseRef.current = release;
          // A resolved acquire isn't proof of full protection (web noop,
          // failed iOS app-switcher blur): warn, but still reveal.
          const gap = hasCaptureProtectionGap();
          setCaptureBlocked(gap);
          if (gap) say(CAPTURE_UNAVAILABLE);
        } catch {
          if (!mountedRef.current) return;
          setCaptureBlocked(true);
          say(CAPTURE_UNAVAILABLE);
        }
      } else {
        releaseCapture();
        setCaptureBlocked(false);
      }
      if (!mountedRef.current) return;
      setRevealed(next);
      say(next ? 'Key shown' : 'Key hidden');
    } finally {
      revealInFlightRef.current = false;
    }
  }, [revealed, releaseCapture, say]);

  // One normalization for the looks-valid check, gate and probe: strip all
  // whitespace. The raw display state is unchanged.
  const trimmed = stripWhitespace(secret);
  const looksValid = trimmed.length === 0 || looksLikeOpenRouterKey(trimmed);
  const showWarning = trimmed.length > 0 && !looksValid;
  // Off-pattern keys stay submittable (the server is authoritative); the
  // Retry-After half of the gate lives in `ConnectButton`/`onConnect`.
  const canSubmit = trimmed.length > 0 && !busy;
  const formatState: 'empty' | 'warning' | 'looks-valid' =
    trimmed.length === 0 ? 'empty' : showWarning ? 'warning' : 'looks-valid';
  const previousFormatStateRef = useRef(formatState);
  useEffect(() => {
    const previous = previousFormatStateRef.current;
    if (formatState === previous) return;
    previousFormatStateRef.current = formatState;
    if (formatState === 'empty') return;
    const timer = setTimeout(() => {
      say(
        formatState === 'warning'
          ? FORMAT_WARNING
          : ephemeral
            ? LOOKS_VALID_EPHEMERAL
            : LOOKS_VALID_STORED
      );
    }, 350);
    return () => clearTimeout(timer);
  }, [formatState, say, ephemeral]);

  // Back/swipe guard while a secret is entered or connecting.
  const guardArmed = trimmed.length > 0 || busy;
  useEffect(() => {
    if (!guardArmed || !navigation?.addListener) return;
    return navigation.addListener('beforeRemove', (event) => {
      if (discardAllowedRef.current) {
        discardAllowedRef.current = false;
        pendingRemoveActionRef.current = null;
        return;
      }
      event.preventDefault();
      pendingRemoveActionRef.current = event.data?.action ?? null;
      if (busy) setConfirmingBusy(true);
      else setConfirmingDiscard(true);
    });
  }, [guardArmed, busy, navigation]);

  // Single change path for typing, system paste and the Paste button.
  const handleSecretChange = useCallback(
    (next: string) => {
      pasteSeqRef.current += 1;
      const sliced = next.slice(0, SECRET_MAX_LENGTH);
      const previous = secretRef.current;
      secretRef.current = sliced;
      setSecret(sliced);
      // A Retry-After error survives edits (the wait must not be editable
      // away); every other error clears on the first correction.
      setError((prev) => (prev && retryAfterRemainingMs(prev) > 0 ? prev : null));
      // Register paste-shaped changes at entry (not single-char typing or
      // pure deletions) so a failed/abandoned probe leaves no pasteable key.
      const trimmedNext = stripWhitespace(sliced);
      const isPasteShaped =
        trimmedNext &&
        trimmedNext !== stripWhitespace(previous) &&
        !(sliced.length === previous.length + 1 && sliced.startsWith(previous)) &&
        !previous.startsWith(sliced);
      if (isPasteShaped) {
        registerCopiedSecret(trimmedNext);
        // Keep the first paste for the discard compare-clear. No clipboard
        // read-back here (would flash the iOS paste banner); the registry
        // sweep covers re-pastes.
        if (!firstPastedSecretRef.current) firstPastedSecretRef.current = trimmedNext;
      }
    },
    [setError]
  );

  // The one way to abandon the field: through `handleSecretChange` (paste
  // sequence invalidated, reveal/capture reset with it).
  const clearField = useCallback(() => {
    firstPastedSecretRef.current = '';
    handleSecretChange('');
    releaseCapture();
    setRevealed(false);
    setCaptureBlocked(false);
  }, [handleSecretChange, releaseCapture]);

  const onPaste = useCallback(async () => {
    if (busy || busyRef.current) return;
    const seq = ++pasteSeqRef.current;
    try {
      // Explicit tap = consent to read. Empty/refused/whitespace-only reads
      // leave the field untouched — a dead Paste must never erase typed input.
      const pasted = await Clipboard.getStringAsync();
      if (pasteSeqRef.current !== seq || busyRef.current) return;
      const trimmedPaste = pasted.trim();
      if (!trimmedPaste) {
        say('Clipboard is empty — nothing pasted. Type or use your system paste menu.');
        return;
      }
      // Register at paste time, capped: never retain a whole clipboard
      // document in memory (or hash it whole) beyond the field's own cap.
      const pastedSlice = trimmedPaste.slice(0, SECRET_MAX_LENGTH);
      firstPastedSecretRef.current = pastedSlice;
      rememberCopiedSecretSecondary(pastedSlice);
      handleSecretChange(pastedSlice);
    } catch {
      if (pasteSeqRef.current !== seq) return;
      say('Clipboard unavailable — type the key or use your system paste menu.');
    }
  }, [busy, handleSecretChange, say]);

  // Stable across keystrokes: candidate/wait are read from the synchronous
  // mirrors, never rendered state, so the memoized button stays memoized.
  const onConnect = useCallback(async () => {
    if (busyRef.current) return;
    pasteSeqRef.current += 1;
    Keyboard.dismiss();
    const candidate = stripWhitespace(secretRef.current);
    if (!candidate) {
      setError(
        new ApiError({
          kind: 'bad_request',
          message: 'Paste a key first.',
          remedy: 'Create one at openrouter.ai/settings/keys.',
        })
      );
      return;
    }
    // Both mirrors are read fresh (store copy retained across mounts, this
    // screen's own copy from an earlier submit that never reached the store).
    const storeError = useCredentialStore.getState().error;
    const waitingError =
      (storeError && retryAfterRemainingMs(storeError) > 0 ? storeError : null) ??
      (errorRef.current && retryAfterRemainingMs(errorRef.current) > 0 ? errorRef.current : null);
    if (waitingError) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    clearError();
    try {
      await connect(candidate);
      const after = useCredentialStore.getState();
      if (after.status !== 'connected' || !after.profile) return;
      // Secondary slot only: never evict an earlier in-app copy's primary
      // registration while it may still be the clipboard content.
      registerCopiedSecret(candidate);
      firstPastedSecretRef.current = '';
      void clearCopiedSecretNow();
      void haptics.success();
      secretRef.current = '';
      setSecret('');
      releaseCapture();
      setRevealed(false);
      setConnectedTier(after.profile.tier);
    } catch (err) {
      const apiErr = toApiError(err);
      if (apiErr.kind === 'cancelled') return;
      void haptics.error();
      // Native-only: ErrorState never announces a first mount natively, and
      // on web its alert block is already the single speaker.
      if (Platform.OS !== 'web') announce(apiErr.message);
      setError(apiErr);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setConfirmingBusy(false);
      setConfirmingDiscard(false);
    }
  }, [clearError, connect, releaseCapture, setError]);

  const handleKeepEditing = useCallback(() => {
    pendingRemoveActionRef.current = null;
    setConfirmingDiscard(false);
    setConfirmingBusy(false);
  }, []);
  const handleDiscardConnect = useCallback(() => {
    // Compare-clear the clipboard copy too, before navigating away.
    void clearPastedKeyFromClipboard(secretRef.current, firstPastedSecretRef.current);
    const action = pendingRemoveActionRef.current;
    pendingRemoveActionRef.current = null;
    discardAllowedRef.current = true;
    setConfirmingDiscard(false);
    if (action && navigation?.dispatch) navigation.dispatch(action as never);
    else router.back();
  }, [navigation]);

  // GET A KEY via the shared hook: settlement ordering for concurrent
  // presses, a visible note on failure, cleared when the next attempt starts.
  const { open: openExternalLink, failedDest: failedExternalDest } = useOpenExternal({
    say,
    clearOnStart: true,
  });
  const onOpenRegularKeyPage = useCallback(() => {
    void openExternalLink(KEYS_URL, 'openrouter.ai/settings/keys');
  }, [openExternalLink]);
  const onOpenManagementKeyPage = useCallback(() => {
    void openExternalLink(MANAGEMENT_KEYS_URL, 'openrouter.ai/settings/management-keys');
  }, [openExternalLink]);

  if (connectedTier) {
    const canGoBack = router.canGoBack();
    const primaryDestination = connectedTier === 'management' ? '/' : '/(tabs)/models';
    return (
      <Screen testID="connect-success">
        <ResultNotice tier={connectedTier} canGoBack={canGoBack} headingRef={successRef} />
        {canGoBack ? (
          // Returning user: back to exactly where they were.
          <Button
            label="Done"
            onPress={() => {
              if (router.canGoBack()) router.back();
            }}
            block
            accessibilityHint="Closes this screen"
          />
        ) : (
          // First run: go where the new tier is useful; Done is the way home.
          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label={connectedTier === 'management' ? 'Go to Overview' : 'Browse models'}
              onPress={() => router.replace(primaryDestination)}
              block
              accessibilityHint="Goes to the first screen for this key type"
            />
            {primaryDestination !== '/' ? (
              <Button
                label="Done"
                variant="secondary"
                onPress={() => router.replace('/')}
                block
                accessibilityHint="Goes to Overview"
              />
            ) : null}
          </View>
        )}
      </Screen>
    );
  }

  const guidanceCopy = TIER_COPY[guidanceTier];

  return (
    <Screen testID="connect">
      <Section gap={theme.spacing.sm}>
        <Text variant="title2" accessibilityRole="header">
          Connect an account
        </Text>
        <Text variant="callout" tone="secondary">
          {guidanceCopy.verdict}
        </Text>
        {/* Only while management guidance is shown — reserving it on the
            regular path left a blank band above the field. */}
        {guidanceTier === 'management' ? (
          <ReservedNoticeRow
            testID="connect-management-consequence-slot"
            text={MANAGEMENT_CONSEQUENCE}
            reserveTexts={[MANAGEMENT_CONSEQUENCE]}
          />
        ) : null}
        {/* Reserved while hydrating so the warning swaps in without
            pushing the field down; not rendered once settled with no key. */}
        {profile || !hydrated ? (
          <ReservedNoticeRow
            testID="connect-stored-key-slot"
            text={profile ? storedKeyWarning : null}
            reserveTexts={[storedKeyWarning]}
          />
        ) : null}
      </Section>

      <Section gap={theme.spacing.md}>
        <SectionHeader title="PASTE A KEY" />
        <Text variant="caption" tone="tertiary">
          {ephemeral ? DESTINATION_DISCLOSURE_EPHEMERAL : DESTINATION_DISCLOSURE}
        </Text>
        <TextField
          accessibilityLabel="OpenRouter API key"
          mono
          warning={showWarning}
          inputFontSize={16}
          secure={!revealed}
          disabled={busy}
          autoFocus={isFirstRun}
          // 16pt stops web focus zoom. `autoComplete="off"` stops iOS
          // offering to write the key into iCloud Keychain.
          autoComplete="off"
          value={secret}
          onChangeText={handleSecretChange}
          onBlur={() => registerCopiedSecret(secretRef.current)}
          editable={!busy}
          returnKeyType="go"
          onSubmitEditing={() => {
            if (canSubmit) void onConnect();
          }}
          maxLength={SECRET_MAX_LENGTH}
          placeholder="sk-or-v1-…"
          footer={
            <SecretFooter
              ephemeral={ephemeral}
              showWarning={showWarning}
              isEmpty={trimmed.length === 0}
              captureBlocked={captureBlocked}
              revealed={revealed}
              busy={busy}
              onPaste={onPaste}
              onToggleReveal={toggleReveal}
            />
          }
        />

        <ConnectButton
          buttonRef={connectInvokerRef}
          canSubmitBase={canSubmit}
          busy={busy}
          retryError={error}
          onSubmit={onConnect}
          defaultHint={connectButtonHint}
        />

        {error ? (
          <View>
            {/* `align="start"` keeps the form's left edge (no centred-state padding). */}
            {/* No `onRetry`: Connect above is the single submit/retry control. */}
            <ErrorState error={error} compact align="start" busy={busy} />
            {!error.retryable ? (
              <View style={[styles.retryRow, { marginTop: theme.spacing.md }]}>
                <Button
                  label="Clear the key and try another"
                  variant="secondary"
                  onPress={() => {
                    // Via `clearField`: invalidates any in-flight paste read.
                    clearField();
                    setError(null);
                    clearError();
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </Section>

      <Section gap={theme.spacing.sm}>
        <SectionHeader title="WHICH KEY DO YOU HAVE?" />
        <Text variant="caption" tone="tertiary">
          OpenRouter decides the key type from the key you paste — selecting a row below only
          changes this guidance.
        </Text>
        <View style={{ gap: theme.spacing.sm }}>
          {TIER_ORDER.map((tier) => (
            <KeyTypeRow
              key={tier}
              tier={tier}
              copy={TIER_COPY[tier]}
              recommended={tier === arrivalTier}
              active={guidanceTier === tier}
              disabled={busy}
              onSelect={setGuidanceTier}
              onAnnounce={say}
            />
          ))}
        </View>
        <Disclosure title="Why this matters">
          <View style={{ gap: theme.spacing.xs, marginTop: theme.spacing.xs }}>
            <Bullet icon="check" tone="success" text={guidanceCopy.unlocks} />
            <Bullet icon="close" tone="warning" text={guidanceCopy.cannot} />
          </View>
        </Disclosure>
      </Section>

      <Sheet
        visible={confirmingDiscard}
        testID="connect-discard-sheet"
        onRequestClose={handleKeepEditing}
        returnFocus={{ ref: connectInvokerRef, label: 'Connect' }}
        title="Discard the pasted key?"
        subtitle="The key you pasted has not been connected yet"
      >
        <Text variant="body" tone="secondary">
          Going back now will clear the pasted key from this screen. It will not be stored unless
          you connect it.
        </Text>
        <View style={{ gap: theme.spacing.sm }}>
          <Button label="Keep editing" variant="secondary" block onPress={handleKeepEditing} />
          <Button
            label="Discard"
            variant="destructive"
            filledDanger
            block
            onPress={handleDiscardConnect}
          />
        </View>
      </Sheet>
      <Sheet
        visible={confirmingBusy}
        testID="connect-busy-sheet"
        onRequestClose={handleKeepEditing}
        returnFocus={{ ref: connectInvokerRef, label: 'Connect' }}
        dismissible={false}
        onBlockedBack={() => say('Still connecting — wait for it to finish.')}
        title="Still connecting…"
        subtitle="Your key is being checked"
      >
        <Text variant="body" tone="secondary">
          Wait for the check to finish before leaving — going back now would interrupt it.
        </Text>
        <View style={{ gap: theme.spacing.sm }}>
          <Button label="Keep waiting" variant="secondary" block onPress={handleKeepEditing} />
        </View>
      </Sheet>

      <GetKeySection
        onOpenRegular={onOpenRegularKeyPage}
        onOpenManagement={onOpenManagementKeyPage}
        failedDest={failedExternalDest}
      />
    </Screen>
  );
}

/* ------------------------------------------------------------ fragments -- */

/**
 * Connect leaf: owns the Retry-After tick so per-second wakes re-render
 * only this subtree. While waiting, the hint names the remaining wait.
 */
const ConnectButton = memo(function ConnectButton({
  buttonRef,
  canSubmitBase,
  busy,
  retryError,
  onSubmit,
  defaultHint,
}: {
  buttonRef: React.RefObject<View | null>;
  /** The non-timer half of the gate: non-empty trimmed secret, not busy. */
  canSubmitBase: boolean;
  busy: boolean;
  retryError: ApiError | null;
  onSubmit: () => void | Promise<void>;
  defaultHint: string;
}) {
  const { waiting, remainingMs } = useRetryWaiting(retryError);
  return (
    <Button
      ref={buttonRef}
      label="Connect"
      onPress={() => {
        void onSubmit();
      }}
      loading={busy}
      disabled={!canSubmitBase || waiting}
      block
      size="lg"
      accessibilityHint={
        waiting ? `Try again in ${formatWaitDurationSpelled(remainingMs)}` : defaultHint
      }
    />
  );
});

/**
 * Warning row whose floor is the tallest wrapped height of `reserveTexts`
 * at 360dp/font scale, grown to the measured line count so swaps never
 * overflow. The floor only grows within a mount. `text: null` = empty band.
 */
function ReservedNoticeRow({
  text,
  warning = true,
  reserveTexts,
  testID,
}: {
  text: string | null;
  warning?: boolean;
  reserveTexts: readonly string[];
  testID?: string;
}) {
  const theme = useTheme();
  const { fontScale, scaledLineHeight } = useCaptionMetrics();
  const [measuredLines, setMeasuredLines] = useState(0);
  const estimatedLines = Math.max(
    1,
    ...reserveTexts.map((reserveText) => reservedCaptionLines(reserveText, fontScale))
  );
  const minHeight = Math.max(estimatedLines, measuredLines) * scaledLineHeight;
  return (
    <View testID={testID} style={[styles.hintRow, { gap: theme.spacing.sm, minHeight }]}>
      {text ? (
        <>
          {warning ? <Icon name="warning" size={16} color={theme.colors.warning} /> : null}
          <Text
            variant="caption"
            tone={warning ? 'warning' : 'tertiary'}
            style={styles.hintText}
            onTextLayout={(event) => {
              const lines = event.nativeEvent.lines.length;
              if (lines > 0) setMeasuredLines((current) => Math.max(current, lines));
            }}
          >
            {text}
          </Text>
        </>
      ) : null}
    </View>
  );
}

/** GET A KEY reference below the paste action. Memoized on stable
 *  callbacks + primitive `failedDest`, so keystrokes skip it. */
const GetKeySection = memo(function GetKeySection({
  onOpenRegular,
  onOpenManagement,
  failedDest,
}: {
  onOpenRegular: () => void;
  onOpenManagement: () => void;
  /** Destination of the last failed open, shown below the rows. */
  failedDest: string | null;
}) {
  const theme = useTheme();
  return (
    <Section gap={theme.spacing.md}>
      <SectionHeader title="GET A KEY" />
      {/* RowGroup: bordered/radius-clipped with the house row divider. */}
      <RowGroup>
        <ListRow
          external
          title="Create a regular key"
          subtitle="openrouter.ai/settings/keys"
          onPress={onOpenRegular}
          accessibilityHint="Opens openrouter.ai in your browser"
        />
        <ListRow
          external
          title="Create a Management key"
          subtitle="openrouter.ai/settings/management-keys"
          onPress={onOpenManagement}
          accessibilityHint="Opens openrouter.ai in your browser"
        />
      </RowGroup>
      {/* Visible half of a failed open (announcement alone left a dead row). */}
      {failedDest ? (
        <Text variant="caption" tone="warning">
          {`Couldn't open that page — go to ${failedDest} yourself.`}
        </Text>
      ) : null}
    </Section>
  );
});

/** TextField footer. Memoized on primitives + stable callbacks. */
const SecretFooter = memo(function SecretFooter({
  ephemeral,
  showWarning,
  isEmpty,
  captureBlocked,
  revealed,
  busy,
  onPaste,
  onToggleReveal,
}: {
  ephemeral: boolean;
  showWarning: boolean;
  isEmpty: boolean;
  captureBlocked: boolean;
  revealed: boolean;
  busy: boolean;
  onPaste: () => void;
  onToggleReveal: () => void;
}) {
  const theme = useTheme();
  // One reserved slot swaps notices without pushing Connect down.
  // Priority while revealed: capture+keyboard, format+keyboard, keyboard.
  const emptyHint = ephemeral ? EMPTY_HINT_EPHEMERAL : EMPTY_HINT_STORED;
  const looksValidHint = ephemeral ? LOOKS_VALID_EPHEMERAL : LOOKS_VALID_STORED;
  const notice =
    captureBlocked && revealed
      ? { warning: true, text: CAPTURE_AND_KEYBOARD_WARNING }
      : revealed && showWarning
        ? { warning: true, text: FORMAT_AND_KEYBOARD_WARNING }
        : revealed
          ? { warning: true, text: KEYBOARD_WARNING }
          : showWarning
            ? { warning: true, text: FORMAT_WARNING }
            : {
                warning: false,
                text: isEmpty ? emptyHint : looksValidHint,
              };
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <ReservedNoticeRow
        text={notice.text}
        warning={notice.warning}
        reserveTexts={[
          FORMAT_WARNING,
          KEYBOARD_WARNING,
          CAPTURE_AND_KEYBOARD_WARNING,
          FORMAT_AND_KEYBOARD_WARNING,
          emptyHint,
          looksValidHint,
        ]}
      />
      <View style={[styles.footerActions, { gap: theme.spacing.sm }]}>
        <Button
          label="Paste"
          variant="ghost"
          size="sm"
          disabled={busy}
          onPress={() => {
            onPaste();
          }}
          accessibilityHint="Fills the field from the clipboard"
        />
        <Button
          label={revealed ? 'Hide' : 'Show'}
          variant="ghost"
          size="sm"
          disabled={busy}
          expanded={revealed}
          onPress={() => {
            void onToggleReveal();
          }}
          accessibilityHint="Toggles whether the pasted key is visible on screen"
        />
      </View>
    </View>
  );
});

/**
 * Guidance button, deliberately not a radio: a press changes only the
 * guidance above (the server decides the tier). State is spoken via the
 * accessible name; the accent border marks the active guidance.
 */
const KeyTypeRow = memo(function KeyTypeRow({
  tier,
  copy,
  recommended,
  active,
  disabled,
  onSelect,
  onAnnounce,
}: {
  tier: CredentialTier;
  copy: TierCopy;
  recommended: boolean;
  active: boolean;
  disabled: boolean;
  onSelect: (tier: CredentialTier) => void;
  onAnnounce: (msg: string) => void;
}) {
  const theme = useTheme();
  const { fontScale: scale } = useCaptionMetrics();
  return (
    <Pressable
      testID={`key-tier-${tier}`}
      onPress={() => {
        void haptics.selection();
        // Always announce (a re-press re-hears the guidance).
        onAnnounce(
          tier === 'management' ? `${copy.verdict} ${MANAGEMENT_CONSEQUENCE}` : copy.verdict
        );
        onSelect(tier);
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled, selected: active }}
      accessibilityLabel={`I have a ${copy.title} — show what it unlocks${recommended ? ', recommended' : ''}${active ? ', currently showing this guidance' : ''}`}
      accessibilityHint="Changes only the guidance above. OpenRouter decides the key type from the key you paste."
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        {
          backgroundColor: theme.colors.surface,
          borderRadius: theme.radius.md,
          borderWidth: theme.hairline,
          // `borderElevated`+card elevation (plain border read as loose text).
          borderColor: active ? theme.colors.accent : theme.colors.borderElevated,
          ...theme.elevation.card,
        },
        (pressed || hovered) && !disabled ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused && !disabled
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
      ]}
    >
      <View style={{ padding: theme.spacing.lg, gap: theme.spacing.sm }}>
        {/* Two-line floor, scaled, keeps both cards equal height. */}
        <View
          style={[
            styles.cardHeader,
            {
              gap: theme.spacing.sm,
              minHeight: theme.type.bodyStrong.lineHeight * Math.ceil(2 * scale),
            },
          ]}
        >
          <Icon
            name={tier === 'management' ? 'keys' : 'key'}
            size={20}
            tone={disabled ? 'disabled' : recommended ? 'accent' : 'secondary'}
          />
          <Text variant="bodyStrong" tone={disabled ? 'disabled' : 'primary'} style={{ flex: 1 }}>
            {copy.title}
          </Text>
          {recommended ? (
            <View
              style={{
                marginTop: theme.spacing.xxs,
                paddingHorizontal: theme.spacing.sm,
                paddingVertical: theme.spacing.xxs,
                backgroundColor: theme.colors.accentSubtle,
                borderRadius: theme.radius.pill,
              }}
            >
              <Text variant="captionStrong" tone={disabled ? 'disabled' : 'accent'}>
                RECOMMENDED
              </Text>
            </View>
          ) : null}
        </View>
        <Text variant="caption" tone={disabled ? 'disabled' : 'secondary'}>
          {copy.summary}
        </Text>
      </View>
    </Pressable>
  );
});

/**
 * Can/cannot line: glyph + words for sighted users, one
 * "Available:/Not available:" stop for assistive tech (glyph hidden).
 */
const Bullet = memo(function Bullet({
  icon,
  tone,
  text,
}: {
  icon: 'check' | 'close';
  tone: 'success' | 'warning';
  text: string;
}) {
  // One accessible stop; the glyph is decorative-hidden.
  const available = icon === 'check';
  return (
    <View
      accessible
      accessibilityLabel={`${available ? 'Available' : 'Not available'}: ${text}`}
      style={styles.bullet}
    >
      <View
        style={styles.bulletIcon}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
      >
        <Icon name={icon} size={13} tone={tone} />
      </View>
      <Text variant="caption" tone="secondary" style={styles.bulletText}>
        {text}
      </Text>
    </View>
  );
});

function ResultNotice({
  tier,
  canGoBack,
  headingRef,
}: {
  tier: CredentialTier;
  canGoBack: boolean;
  /** iOS focus target: the heading node itself. */
  headingRef: React.Ref<React.ComponentRef<typeof Text>>;
}) {
  const theme = useTheme();
  const copy = TIER_COPY[tier];
  return (
    <Surface
      level="sunken"
      bordered
      padding={theme.spacing.xl}
      style={{ marginTop: theme.spacing.xxl }}
    >
      <View style={styles.resultIcon}>
        <Icon name="lock" size={26} tone="success" />
      </View>
      <Text
        ref={headingRef}
        variant="title2"
        center
        accessibilityRole="header"
        style={{ marginTop: theme.spacing.lg }}
        // Web: programmatically focusable, kept out of the tab order.
        {...(Platform.OS === 'web' ? { tabIndex: -1 } : null)}
      >
        Connected
      </Text>
      <View style={styles.resultChip}>
        <Chip label={copy.title.toUpperCase()} tone="success" />
      </View>
      <Text variant="callout" tone="secondary" center style={{ marginTop: theme.spacing.md }}>
        {canGoBack ? NEXT_WHEN_BACK : copy.nextWhenNoBack}
      </Text>
      <Text variant="caption" tone="tertiary" center style={{ marginTop: theme.spacing.md }}>
        {isEphemeralStorage()
          ? 'Stored only in memory for this browsing session — any script on this origin could read it. It is never shown in full again.'
          : 'The key is stored on this device only and is never shown in full again.'}
      </Text>
    </Surface>
  );
}

const styles = StyleSheet.create({
  hintRow: { flexDirection: 'row', alignItems: 'flex-start' },
  hintText: { flex: 1 },
  footerActions: { flexDirection: 'row', justifyContent: 'flex-end' },
  cardHeader: { flexDirection: 'row', alignItems: 'flex-start' },
  bullet: { flexDirection: 'row', marginTop: 10 },
  bulletIcon: { width: 18, paddingTop: 2 },
  bulletText: { flex: 1 },
  retryRow: { alignItems: 'flex-start' },
  resultIcon: { alignItems: 'center' },
  resultChip: { alignItems: 'center', marginTop: 12 },
});
