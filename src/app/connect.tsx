/**
 * Connect — the credential entry flow.
 *
 * Presented modally by the root layout. The whole screen exists to get one
 * thing right: a key is validated against `GET /api/v1/key` *before* it is
 * written anywhere. `useCredentialStore.connect` does that probe, and a failed
 * probe never reaches the vault, so a typo costs a retry and nothing else.
 *
 * Task-first order: the paste field and its Connect action sit directly under
 * a one-line tier verdict, reachable without scrolling past reference material
 * (and above the keyboard at small phone heights, via `Screen`'s keyboard
 * insets — there is deliberately no bespoke keyboard-avoiding copy here). The
 * "selecting a row only changes guidance" caption lives with the WHICH KEY
 * rows it describes, not in this preamble, so the preamble stays title +
 * verdict and Connect clears the keyboard on a small phone. The
 * two key types are guidance rows *below* the action — plain buttons that
 * only change the explanatory copy, never the submission: OpenRouter decides
 * the tier from the pasted key itself, so radio semantics promising a
 * submitted choice would be a lie. A user who already has a key must not
 * scroll past an essay to reach the field, but a user about to paste the
 * wrong class of key still gets the deciding sentence above the field, and
 * the full can/cannot detail behind one disclosure.
 *
 * The two credential classes are not a subset relationship. A regular
 * inference key and a Management key can each do things the other cannot, so
 * the choice is explained — up front in one line, and in full below the
 * action — rather than discovered as a 403 three screens later. Screens that
 * gate on a Management key arrive with `intent: 'management'`; the screen
 * opens on that tier's guidance and recommendation (validated, frozen at
 * mount), while plain no-key arrivals keep the regular default.
 *
 * Paste-a-key is the only path, and the only one this build offers. The OAuth
 * PKCE module (`lib/auth/pkce.ts`) is real and tested but unwired: sending the
 * user to `openrouter.ai/auth` needs a callback URL that comes back into the
 * app, and this build has no verified universal-link domain. A permanently
 * disabled button with copy claiming the feature works is a fabricated
 * capability, so the section is not here at all — see the module's own doc
 * comment.
 */

import { openExternalOrSay } from '../lib/external';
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
  useWindowDimensions,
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
import { useCredentialStore } from '../state/credential';
import { haptics, useTheme } from '../theme/ThemeProvider';

interface TierCopy {
  title: string;
  /** The one-line verdict shown above the field for the guidance tier. */
  verdict: string;
  /** At most two visible lines on the selectable row. */
  summary: string;
  unlocks: string;
  cannot: string;
  /** The single next-step sentence on the success screen, first-run branch. */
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
      'Cannot read the account balance, the 30-day activity rollup, analytics, or the list of keys on the account, and cannot manage BYOK provider credentials, workspace budgets, organization members or guardrails. Those are Management-key surfaces.',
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

/** Pre-submission Management consequence. It rides inside the tier-swapped
 *  verdict block directly above the field whenever the management guidance
 *  is on screen, so the warning precedes entry for every arrival type
 *  (prominent-disclosure requirement) without a separately inserted row
 *  pushing the Connect button down when the tier flips. */
const MANAGEMENT_CONSEQUENCE =
  'A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it.';
/** Footer notice texts, kept as constants so the visual notice and the
 *  ticking announcements say the same words. */
const FORMAT_WARNING =
  'This does not look like an OpenRouter key. You can still try — OpenRouter has the final say.';
const KEYBOARD_WARNING = 'While shown, your keyboard app can also see what you type.';
const CAPTURE_AND_KEYBOARD_WARNING =
  'Screen-capture protection is unavailable, so this key can be captured while shown. Your keyboard app can also see what you type.';
/** The revealed + off-pattern combination, shortened ("OpenRouter has the
 *  final say" is dropped) so it fits the same three-line footer slot as
 *  every other notice at 360dp instead of overflowing it. */
const FORMAT_AND_KEYBOARD_WARNING =
  'This does not look like an OpenRouter key. You can still try. While shown, your keyboard app can also see what you type.';

/** The caption line height scaled by the user's font scale — the unit every
 *  reserved notice slot below is sized in (`lineHeight × wrapped lines`), so a
 *  slot does not under-reserve at raised font scales where a raw token
 *  line height would match the real text only at 1x (the `States.tsx`
 *  `useScaledLineHeight` pattern). */
function useScaledCaptionLineHeight(): number {
  const theme = useTheme();
  const { fontScale } = useWindowDimensions();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return theme.type.caption.lineHeight * scale;
}
/** One line at 360dp: the preamble above the field stays short enough that
 *  Connect clears the keyboard on small phones (see the header note). */
const DESTINATION_DISCLOSURE = 'Only to openrouter.ai to verify; stored here.';
/** The ephemeral-storage (web) form of the same disclosure: there is no
 *  device keychain to store into — the vault holds the key in memory for
 *  the browsing session only, so "stored here" would imply a protection
 *  (and a persistence) this build does not have. */
const DESTINATION_DISCLOSURE_EPHEMERAL =
  'Only to openrouter.ai to verify; stored only in memory for this browsing session — any script on this origin could read it.';
const SECRET_MAX_LENGTH = 512;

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
  // Reactive, not a mount-frozen read: a profile that lands after late
  // hydration must still surface the replacement notice below.
  const profile = useCredentialStore((s) => s.profile);
  const hydrated = useCredentialStore((s) => s.hydrated);
  const scaledCaptionLineHeight = useScaledCaptionLineHeight();

  const params = useLocalSearchParams<{ intent?: string | string[] }>();
  const navigation = useNavigation?.() as unknown as NavigationLike | null | undefined;
  const [secret, setSecret] = useState('');
  const [revealed, setRevealed] = useState(false);
  // True only while the key is shown after capture protection failed to
  // engage: the toggle still reveals (protection unavailable must not hide
  // the user's own key), but the footer then says so instead of implying
  // the usual protection is in place.
  const [captureBlocked, setCaptureBlocked] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [confirmingBusy, setConfirmingBusy] = useState(false);
  const pendingRemoveActionRef = useRef<unknown>(null);
  const discardAllowedRef = useRef(false);
  // Sheet `returnFocus` invoker for both back-guard sheets (discard and
  // busy): neither sheet is opened by a button press — hardware/system back
  // raises them through the `beforeRemove` guard below — so dismissal
  // ("Keep editing" / "Keep waiting") returns accessibility focus to the
  // screen's primary action, the Connect (submit) button, the same choice
  // the key-detail discard sheet makes with Save changes. `Button` forwards
  // its ref to the host Pressable (the keys create-key pattern), which is
  // what `Sheet` resolves with `findNodeHandle`.
  const connectInvokerRef = useRef<View>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const pasteSeqRef = useRef(0);
  // One announcement mechanism on every platform: `announce()` speaks
  // natively and, on web, writes the singleton aria-live region (repeats
  // re-announce via its alternated suffix), so this screen carries no live
  // region of its own — a second region spoke every message twice on web.
  const say = useCallback((msg: string) => {
    announce(msg);
  }, []);
  // Arrival intent: management-gated screens navigate here with
  // `intent: 'management'` (plain no-key prompts may pass 'regular' or
  // nothing), so the screen opens on the guidance — and the RECOMMENDED
  // badge — for the key the user was actually asked for, instead of always
  // steering someone who needs balance/analytics toward an inference key.
  // Validated and frozen at mount: only the two tier names are honoured
  // (a repeated param resolves to its first value, as on the detail
  // screens), anything else falls back to regular, and later param changes
  // or row presses move only `guidanceTier`, never the recommendation.
  const [arrivalTier] = useState<CredentialTier>(() => {
    const raw = Array.isArray(params.intent) ? params.intent[0] : params.intent;
    return raw === 'management' || raw === 'regular' ? raw : 'regular';
  });
  // The tier whose guidance the rows are showing. It opens on the arrival
  // tier (regular unless a management gate sent the user here), so the
  // verdict line above the field matches the key being asked for before the
  // user touches anything. This state only ever changes explanatory copy —
  // `onConnect` submits the pasted key and the server decides the tier.
  const [guidanceTier, setGuidanceTier] = useState<CredentialTier>(arrivalTier);
  // Seeded from the store regardless of status. `connect()` deliberately
  // does not write a rejected candidate's error into the store when a working
  // credential is still live, so a store error at mount is never that stale
  // rejection — but store errors are not only `invalid` verdicts: a
  // disconnect that clears the keychain yet fails the clipboard sweep lands
  // `disconnected` + error, and a failed keychain delete keeps its error
  // alongside the still-stored credential. Gating the seed on `invalid`
  // hid both. The seeded error is shown once, then cleared from the store
  // (effect below) so a remount does not reseed and re-show it.
  const [error, setError] = useState<ApiError | null>(() => useCredentialStore.getState().error);
  const seededErrorRef = useRef(error);
  // A server Retry-After wait must not be editable away: the ErrorState
  // countdown only ever gated its own button, so the deadline carried by
  // the retained error gates Connect itself. The error is kept on screen
  // (and kept by `handleSecretChange`) for the whole wait; `retryNow`
  // ticks on the same adaptive cadence ErrorState uses (minute boundaries
  // above a minute, then per-second to the deadline) so Connect
  // re-enables exactly when the wait the user was shown expires.
  const [retryNow, setRetryNow] = useState(() => Date.now());
  const errorRetryUntil = error?.retryAfterUntil;
  useEffect(() => {
    if (!errorRetryUntil) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      const remaining = errorRetryUntil - Date.now();
      if (remaining <= 0) {
        setRetryNow(Date.now());
        return;
      }
      const delay =
        remaining > 60_000 ? remaining - (Math.ceil(remaining / 60_000) - 1) * 60_000 : 1000;
      timer = setTimeout(() => {
        setRetryNow(Date.now());
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [errorRetryUntil]);
  const retryWaiting = errorRetryUntil !== undefined && errorRetryUntil > retryNow;
  useEffect(() => {
    if (seededErrorRef.current) clearError();
  }, [clearError]);
  const [connectedTier, setConnectedTier] = useState<CredentialTier | null>(null);
  // autoFocus only on a genuine first run. `profile === null` alone cannot
  // say that: it is also true just after a disconnect, after the stored key
  // was rejected, and on a cold-start deep link that mounts before hydration
  // settles — and Settings' disconnect flow lands here via
  // `router.replace('/connect')`, where the keyboard popping up over the
  // screen is exactly the context-hiding this guard exists to avoid. So the
  // gate is the full first-run signature at mount: vault hydrated, still
  // disconnected, and epoch 0 (every disconnect/invalid bumps it). Frozen
  // at mount: a successful connect must not retroactively focus.
  const [isFirstRun] = useState(() => {
    const s = useCredentialStore.getState();
    return s.profile === null && s.status === 'disconnected' && s.epoch === 0 && s.hydrated;
  });
  // Ref to the inner 'Connected' heading Text inside ResultNotice — iOS
  // focus lands on that node alone, never on a wrapper grouping the card.
  const successRef = useRef<React.ComponentRef<typeof Text>>(null);
  const successAnnouncedRef = useRef(false);
  // Once per success transition: iOS moves focus to the new heading, Android/
  // web announce — never both on one platform (double-speak).
  useEffect(() => {
    if (!connectedTier || successAnnouncedRef.current) return;
    successAnnouncedRef.current = true;
    if (Platform.OS === 'ios') {
      const node = successRef.current ? findNodeHandle(successRef.current) : null;
      const target = node ?? successRef.current;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else {
      // `announce()` owns web too (the singleton live region), so this one
      // call is the whole non-iOS announcement.
      announce(`Connected — ${TIER_COPY[connectedTier].title}`);
    }
  }, [connectedTier]);

  // The pasted secret lives in component state for exactly as long as the form
  // is on screen. Clearing it on the way out means it cannot be captured by a
  // later unmount, a screen recording of state, or a fast-refresh snapshot.
  // Screen-capture protection while the pasted secret is revealed, through
  // the shared ref-counted guard (`lib/screenCapture`): the platform flag is device-wide,
  // so a direct `allowScreenCaptureAsync` here would clear it under any
  // other surface still holding protection (a stacked reveal beneath, a
  // money-route hold), and a direct `prevent` would not be released by
  // their cleanup. The hold's release lives in a ref, requested
  // synchronously before the await (the guard increments its count
  // synchronously), so an unmount during the in-flight engage releases the
  // moment it lands instead of stranding FLAG_SECURE app-wide or setting
  // state on an unmounted screen.
  const mountedRef = useRef(true);
  const captureRequestedRef = useRef(false);
  const captureReleaseRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      captureRequestedRef.current = false;
      captureReleaseRef.current?.();
      captureReleaseRef.current = null;
      setSecret('');
    };
  }, []);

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
          // A resolved acquire is not proof of full protection: web resolves
          // a noop (no native flag exists there) and a failed iOS
          // app-switcher engage leaves the recents thumbnail uncovered.
          // Reconcile against the gap report and warn honestly — the reveal
          // still proceeds below, and `captureBlocked` swaps the footer to
          // the capture+keyboard warning while the key is shown.
          const gap = hasCaptureProtectionGap();
          setCaptureBlocked(gap);
          if (gap)
            say(
              'Screen-capture protection is unavailable, so this key can be captured while shown.'
            );
        } catch {
          if (!mountedRef.current) return;
          setCaptureBlocked(true);
          say('Screen-capture protection is unavailable, so this key can be captured while shown.');
        }
      } else {
        captureRequestedRef.current = false;
        captureReleaseRef.current?.();
        captureReleaseRef.current = null;
        setCaptureBlocked(false);
      }
      if (!mountedRef.current) return;
      setRevealed(next);
      say(next ? 'Key shown' : 'Key hidden');
    } finally {
      revealInFlightRef.current = false;
    }
  }, [revealed, say]);

  // ONE normalization, used by the looks-valid check, the submit gate and the
  // probe itself: strip every whitespace character. A key copied out of an
  // email or a wrapped terminal line routinely carries stray spaces and
  // newlines; `trim()` alone left interior breaks in the submitted secret
  // while the length check happily called it valid. The raw display state is
  // unchanged — what the user sees is what they pasted.
  const trimmed = secret.replace(/\s+/g, '');
  const looksValid = trimmed.length === 0 || looksLikeOpenRouterKey(trimmed);
  const showWarning = trimmed.length > 0 && !looksValid;
  // The server stays authoritative: an off-pattern key can still be submitted
  // (the pattern is a local heuristic, not a proof), it just *looks* different
  // while the user decides — see the warning hint below.
  const canSubmit = trimmed.length > 0 && !busy && !retryWaiting;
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
          ? 'This does not look like an OpenRouter key. You can still try — OpenRouter has the final say.'
          : 'Looks like an OpenRouter key. It will be verified before it is stored.'
      );
    }, 350);
    return () => clearTimeout(timer);
  }, [formatState, say]);

  // Back/swipe guard for a half-entered secret or an in-flight connect
  // (item 40). Armed while there is something to lose; on success the secret
  // is cleared before any programmatic navigation, so it disarms itself.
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

  // The single change path every entry route funnels through — typing, the
  // system paste menu, and the explicit Paste button below — so validation
  // and error clearing can never disagree between them.
  const handleSecretChange = useCallback((next: string) => {
    pasteSeqRef.current += 1;
    setSecret(next.slice(0, SECRET_MAX_LENGTH));
    // A Retry-After error survives an edit: clearing it here let the user
    // re-probe inside the very wait the error named, with the countdown
    // gone. The corrected key can be prepared during the wait; Connect
    // stays disabled (and `onConnect` refuses) until it expires. Every
    // other error still clears on the first correction, as before.
    setError((prev) => (prev && retryAfterRemainingMs(prev) > 0 ? prev : null));
  }, []);

  const onPaste = useCallback(async () => {
    if (busy || busyRef.current) return;
    const seq = ++pasteSeqRef.current;
    try {
      // Reading the clipboard on an explicit tap is the consent case on both
      // platforms — no permission prompt, no polling. An empty or refused
      // read (web prompt denied, nothing copied yet) leaves the field exactly
      // as it was: a dead Paste press must never clear what is already typed.
      const pasted = await Clipboard.getStringAsync();
      if (pasteSeqRef.current !== seq || busyRef.current) return;
      if (!pasted) {
        say('Clipboard is empty — nothing pasted. Type or use your system paste menu.');
        return;
      }
      handleSecretChange(pasted.trim().slice(0, SECRET_MAX_LENGTH));
    } catch {
      if (pasteSeqRef.current !== seq) return;
      say('Clipboard unavailable — type the key or use your system paste menu.');
    }
  }, [busy, handleSecretChange, say]);

  const onConnect = useCallback(async () => {
    if (busyRef.current) return;
    pasteSeqRef.current += 1;
    Keyboard.dismiss();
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
    // Store-level waits are gated here as well as in the button: the
    // keyboard-submit path funnels through this handler, so an active
    // Retry-After wait refuses without probing and keeps the retained
    // error (with its countdown) on screen.
    if (error && retryAfterRemainingMs(error) > 0) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    clearError();
    try {
      await connect(trimmed);
      const after = useCredentialStore.getState();
      if (after.status !== 'connected' || !after.profile) return;
      // Secondary slot, never the primary: the pasted key may be a different
      // secret from an earlier in-app copy still sitting in the clipboard
      // under a live primary registration. Registering into the primary
      // would evict that earlier copy's only wipe coverage while the
      // clipboard still holds it; the secondary slot covers this paste
      // alongside it, and `clearCopiedSecretNow` compares both slots.
      rememberCopiedSecretSecondary(trimmed);
      void clearCopiedSecretNow();
      void haptics.success();
      setSecret('');
      captureRequestedRef.current = false;
      captureReleaseRef.current?.();
      captureReleaseRef.current = null;
      setRevealed(false);
      setConnectedTier(after.profile.tier);
    } catch (err) {
      const apiErr = toApiError(err);
      if (apiErr.kind === 'cancelled') return;
      void haptics.error();
      setError(apiErr);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setConfirmingBusy(false);
      setConfirmingDiscard(false);
    }
  }, [clearError, connect, error, trimmed]);

  const handleKeepEditing = useCallback(() => {
    pendingRemoveActionRef.current = null;
    setConfirmingDiscard(false);
    setConfirmingBusy(false);
  }, []);
  const handleDiscardConnect = useCallback(() => {
    const action = pendingRemoveActionRef.current;
    pendingRemoveActionRef.current = null;
    discardAllowedRef.current = true;
    setConfirmingDiscard(false);
    if (action && navigation?.dispatch) navigation.dispatch(action as never);
    else router.back();
  }, [navigation]);

  const finish = useCallback(() => {
    if (router.canGoBack()) router.back();
  }, []);

  const onOpenRegularKeyPage = useCallback(() => {
    void openExternalOrSay(KEYS_URL, say, 'openrouter.ai/settings/keys');
  }, [say]);
  const onOpenManagementKeyPage = useCallback(() => {
    void openExternalOrSay(MANAGEMENT_KEYS_URL, say, 'openrouter.ai/settings/management-keys');
  }, [say]);

  if (connectedTier) {
    const canGoBack = router.canGoBack();
    const primaryDestination = connectedTier === 'management' ? '/' : '/(tabs)/models';
    return (
      <Screen testID="connect-success">
        <ResultNotice tier={connectedTier} canGoBack={canGoBack} headingRef={successRef} />
        {canGoBack ? (
          // A returning user (add/replace a key from Settings) goes back to
          // exactly where they were — replacing their stack with a tier
          // destination would hijack that return.
          <Button label="Done" onPress={finish} block accessibilityHint="Closes this screen" />
        ) : (
          // First run: there is no back stack to return to, and landing on
          // Settings proved nothing. Go where the just-connected tier is
          // useful — Overview (balance) for management, the catalog for
          // regular — with Done kept as the secondary route home.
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
          Connect an OpenRouter account
        </Text>
        <Text variant="callout" tone="secondary">
          {guidanceCopy.verdict}
          {guidanceTier === 'management' ? ` ${MANAGEMENT_CONSEQUENCE}` : ''}
        </Text>
        {/* Reserved slot (two caption lines) while a stored key exists or is
            still hydrating: the late-hydration arrival of this warning then
            swaps into space that was already there instead of pushing the
            field and Connect down. Once hydration settles with no stored
            key the slot is not rendered at all, so a genuine first run
            pays no blank height for a warning that cannot come. */}
        {profile || !hydrated ? (
          <View
            style={[
              styles.hintRow,
              { gap: theme.spacing.sm, minHeight: scaledCaptionLineHeight * 2 },
            ]}
          >
            {profile ? (
              <>
                <Icon name="warning" size={16} color={theme.colors.warning} />
                <Text variant="caption" tone="warning" style={styles.hintText}>
                  A key is already stored on this device — connecting another replaces it.
                </Text>
              </>
            ) : null}
          </View>
        ) : null}
      </Section>

      <Section gap={theme.spacing.md}>
        <SectionHeader title="PASTE A KEY" />
        <Text variant="caption" tone="tertiary">
          {isEphemeralStorage() ? DESTINATION_DISCLOSURE_EPHEMERAL : DESTINATION_DISCLOSURE}
        </Text>
        <TextField
          accessibilityLabel="OpenRouter API key"
          mono
          warning={showWarning}
          inputFontSize={16}
          secure={!revealed}
          disabled={busy}
          autoFocus={isFirstRun}
          // `warning` + 16pt: an off-pattern paste gets the warning border
          // (the footer carries the words), and 16pt stops the web build's
          // focus zoom — see ui/TextField.
          // `autoComplete="off"` is load-bearing, not decoration: RN maps it
          // to iOS `textContentType="none"` (and Android autocomplete off),
          // which is the opt-out that stops iOS offering to write the key
          // into iCloud Keychain — a copy of the credential outside this
          // device's keychain, which the copy on this screen promises does
          // not exist.
          autoComplete="off"
          value={secret}
          onChangeText={handleSecretChange}
          editable={!busy}
          returnKeyType="go"
          onSubmitEditing={() => {
            if (canSubmit) void onConnect();
          }}
          maxLength={SECRET_MAX_LENGTH}
          placeholder="sk-or-v1-…"
          footer={
            <SecretFooter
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

        <Button
          ref={connectInvokerRef}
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
          <View>
            {/* Start-aligned inside this left-aligned form: the centred
                full-screen composition (24dp side padding, 20dp vertical
                padding, centred text and retry) broke the form's left
                edge. The style override stands in until `ErrorState`
                grows a proper start-aligned variant. */}
            <ErrorState
              error={error}
              compact
              style={{
                alignItems: 'flex-start',
                justifyContent: 'flex-start',
                paddingHorizontal: 0,
                paddingVertical: 0,
              }}
              onRetry={
                // A seeded (mount) error with an empty field must keep its
                // explanation: an unconditional retry fires `onConnect`
                // empty and replaces it with 'Paste a key first.'. Real
                // submit errors only arise from a non-empty submit (and any
                // edit clears them), so gating on the trimmed secret is
                // exact, not a special case for seeded errors.
                error.retryable && trimmed.length > 0 ? () => void onConnect() : undefined
              }
              busy={busy}
            />
            {!error.retryable ? (
              <View style={styles.retryRow}>
                <Button
                  label="Clear the key and try another"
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
      />
    </Screen>
  );
}

/* ------------------------------------------------------------ fragments -- */

/** GET A KEY reference, rendered below the paste action for every arrival so
 *  field + Connect sit directly under the verdict. Memoized: rebuilt from
 *  stable callbacks only, so per-keystroke renders skip it entirely. */
const GetKeySection = memo(function GetKeySection({
  onOpenRegular,
  onOpenManagement,
}: {
  onOpenRegular: () => void;
  onOpenManagement: () => void;
}) {
  const theme = useTheme();
  return (
    <Section gap={theme.spacing.md}>
      <SectionHeader title="GET A KEY" />
      {/* RowGroup, not a hand-rolled Surface: bordered and radius-clipped
          (a pressed row's fill cannot paint square corners over the card
          radius) with the house text-column-inset divider. The Management
          consequence is NOT repeated here — it stands above the paste
          field, where it precedes entry; a second verbatim instance under
          this card read as a paste error and diluted the disclosure. */}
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
    </Section>
  );
});

/** TextField footer: format hint, capture warning, Paste/Show actions.
 *  Memoized on primitives + stable callbacks so a keystroke that changes
 *  none of them skips the footer subtree (and its Button allocations). */
const SecretFooter = memo(function SecretFooter({
  showWarning,
  isEmpty,
  captureBlocked,
  revealed,
  busy,
  onPaste,
  onToggleReveal,
}: {
  showWarning: boolean;
  isEmpty: boolean;
  captureBlocked: boolean;
  revealed: boolean;
  busy: boolean;
  onPaste: () => void;
  onToggleReveal: () => void;
}) {
  const theme = useTheme();
  const scaledCaptionLineHeight = useScaledCaptionLineHeight();
  // One reserved notice slot (three scaled caption lines — the longest
  // notice at 360dp) carries whichever notice is current: the off-pattern
  // warning swaps against the one-line hint, and revealing swaps in the
  // keyboard/capture warning. Because the slot's height never changes,
  // none of those swaps push Paste/Show or the Connect button below them
  // at the moment the user reaches for Connect. Priority while revealed:
  // capture+keyboard, then format+keyboard, then keyboard alone; the
  // format hint is the only casualty, and only while the key is shown.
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
                text: isEmpty
                  ? 'The key is checked against OpenRouter before it is saved.'
                  : 'Looks like an OpenRouter key. It will be verified before it is stored.',
              };
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <View
        style={[styles.hintRow, { gap: theme.spacing.sm, minHeight: scaledCaptionLineHeight * 3 }]}
      >
        {notice.warning ? <Icon name="warning" size={16} color={theme.colors.warning} /> : null}
        <Text
          variant="caption"
          tone={notice.warning ? 'warning' : 'tertiary'}
          style={styles.hintText}
        >
          {notice.text}
        </Text>
      </View>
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
 * One key type as a plain guidance button — deliberately NOT a radio. The
 * row changes only the explanatory copy above the field; `onConnect`
 * submits whatever key was pasted and the server decides the tier from it.
 * Radio semantics (radiogroup + selected state) promise a submitted choice
 * this screen never makes, so the label says what the press actually does:
 * "show what it unlocks". The recommended key — the arrival intent, regular
 * unless a management gate sent the user here — carries a solid
 * `accentSubtle` pill whose label is `captionStrong` — the old micro-label
 * in chartreuse on a tinted wash was the deciding cue at 11pt and read as
 * decoration. The accent border marks whose guidance is on screen; it is
 * never the only cue: the accessible name carries `selected`, `recommended`
 * and `currently showing this guidance`, so the persistent state is spoken
 * even after the activation-time verdict announcement has passed.
 */
const KeyTypeRow = memo(function KeyTypeRow({
  tier,
  copy,
  recommended = false,
  active,
  disabled,
  onSelect,
  onAnnounce,
}: {
  tier: CredentialTier;
  copy: TierCopy;
  recommended?: boolean;
  active: boolean;
  disabled: boolean;
  onSelect: (tier: CredentialTier) => void;
  onAnnounce?: (msg: string) => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      testID={`key-tier-${tier}`}
      onPress={() => {
        void haptics.selection();
        // Always announce — including a re-press of the active row, which
        // is how a reader re-hears the guidance — and for Management
        // include the above-the-field consequence, which appears far
        // earlier in traversal than the row that caused it.
        (onAnnounce ?? announce)(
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
          borderColor: active ? theme.colors.accent : theme.colors.border,
        },
        (pressed || hovered) && !disabled ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused && !disabled
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
      ]}
    >
      <View style={{ padding: theme.spacing.lg, gap: theme.spacing.sm }}>
        {/* Two-line floor for both tiers: the regular title wraps at 360dp
            (and both wrap at raised font scales), so reserving two
            bodyStrong lines keeps the sibling cards equal height, the gap
            keeps the title clear of the pill, and the pill's top margin
            aligns it to the first title line instead of the midpoint of
            a two-line title. */}
        <View
          style={[
            styles.cardHeader,
            {
              gap: theme.spacing.sm,
              minHeight: theme.type.bodyStrong.lineHeight * 2,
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
 * A can/cannot line. The glyph carries the meaning, not just colour: a
 * check for the granted fact (never a plus — plus reads as "add", not
 * "granted", the house rule Settings' FactList states). Memoized like its
 * sibling fragments: props are primitives that change only with the
 * guidance tier, so an open disclosure must not re-render both rows (and
 * their SymbolViews) on every keystroke.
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
});

function ResultNotice({
  tier,
  canGoBack,
  headingRef,
}: {
  tier: CredentialTier;
  canGoBack: boolean;
  /** iOS accessibility-focus target: the 'Connected' heading node itself.
   *  Forwarding to the heading (not wrapper `accessible` on the card) keeps
   *  the chip, next-step and storage lines as their own reader stops. */
  headingRef?: React.Ref<React.ComponentRef<typeof Text>>;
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
