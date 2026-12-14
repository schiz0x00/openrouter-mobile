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

/** Pre-submission Management consequence. It renders as its own warning row
 *  (warning glyph + warning tone, like the stored-key warning beneath it)
 *  directly above the field whenever the management guidance is on screen,
 *  so the warning precedes entry for every arrival type
 *  (prominent-disclosure requirement) and reads at least as alarming as the
 *  lesser stored-key fact below it. The slot renders ONLY while the
 *  management guidance is on screen (#0): reserving it on the default
 *  regular path left a permanent blank band above the field on exactly
 *  the small phones the task-first order protects. Flipping the tier is
 *  a user-tapped act below the field, so the field absorbing the row's
 *  height then is acceptable; while the slot IS rendered it reserves
 *  the row's wrapped height at the current font scale (#6). */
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
/** The two non-warning footer/announcement lines, in stored (native) and
 *  ephemeral (web) forms: on web the vault holds the key in memory for the
 *  browsing session only, so "saved/stored" would promise a persistence the
 *  same screens' ephemeral disclosures deny (#2). */
const EMPTY_HINT_STORED = 'The key is checked against OpenRouter before it is saved.';
const EMPTY_HINT_EPHEMERAL =
  'The key is checked against OpenRouter before it is held for this browsing session.';
const LOOKS_VALID_STORED = 'Looks like an OpenRouter key. It will be verified before it is stored.';
const LOOKS_VALID_EPHEMERAL =
  'Looks like an OpenRouter key. It will be verified before it is held for this browsing session.';
const SECRET_MAX_LENGTH = 512;

/** The caption line height scaled by the user's font scale — the unit every
 *  reserved notice slot below is sized in (`lineHeight × wrapped lines`), so a
 *  slot does not under-reserve at raised font scales where a raw token
 *  line height would match the real text only at 1x (the `States.tsx`
 *  `useScaledLineHeight` pattern). */
function useCaptionMetrics(): { fontScale: number; scaledLineHeight: number } {
  const theme = useTheme();
  // The shared refcounted subscription (`ui/useDisplayFontScale`), not
  // `useWindowDimensions`: a fresh dimensions object on every change
  // re-rendered this screen root (and SecretFooter) on each keyboard /
  // rotation resize tick even though the font scale alone is read here.
  const fontScale = useDisplayFontScale();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return { fontScale: scale, scaledLineHeight: theme.type.caption.lineHeight * scale };
}

/** Wrapped lines a caption needs at 360dp, scaled by font scale (#6).
 *  Calibration: the text column in a hint row at 360dp is ~304dp wide
 *  (360 − 32 screen padding − 16 warning glyph − 8 gap), which fits ~47
 *  characters of 13pt caption text per line at 1x. A string therefore
 *  needs `ceil(len / 47)` lines at 1x, and at a raised font scale the
 *  glyphs grow so the same string needs that many more wrapped lines —
 *  `ceil(baseLines × fontScale)` (the 133-char capture warning: 3 lines
 *  at 1x, 4 at 1.3x, 6 at 2x). A fixed line count × scaled line height
 *  under-reserved exactly there: the slot overflowed at reveal/flip time
 *  and shoved the field and Connect down. Sizing from the narrowest
 *  supported width over-reserves slightly on wider phones, which is the
 *  safe direction; `ReservedNoticeRow` additionally grows its floor to
 *  the measured line count (`onTextLayout`) so an unlucky word wrap can
 *  never reintroduce the shift. */
function reservedCaptionLines(text: string, fontScale: number): number {
  const baseLines = Math.max(1, Math.ceil(text.length / 47));
  return Math.max(1, Math.ceil(baseLines * fontScale));
}

/**
 * Clears a pasted key from the clipboard, but only while it is still the
 * clipboard content (the BYOK `clearPastedSecretFromClipboard` pattern,
 * #8): read first, register nothing yet. Paste A, then edit one character
 * to B (the canonical fix-a-typo flow) and discard B — the system
 * clipboard still holds A, which the field's current value B can never
 * match, so comparing only B left A pasteable until the registry sweep.
 * Blanking on a match with EITHER the current field value or the
 * first-pasted value covers both the unchanged paste and paste-then-edit.
 * Only a value actually found on the clipboard is (re-)registered,
 * afterwards: if this direct clear is raced by a replacement, the
 * registry's sweep and wipe coverage still blank the found paste, and a
 * mismatch (the user copied something else since) registers nothing over
 * their clipboard. Registrations stay within `SECRET_MAX_LENGTH` (#7) —
 * the field never holds more, so nothing longer is ever retained.
 */
async function clearPastedKeyFromClipboard(
  secret: string,
  firstPastedSecret?: string
): Promise<void> {
  const trimmed = secret.replace(/\s+/g, '');
  const firstPasted = (firstPastedSecret ?? '').replace(/\s+/g, '');
  if (!trimmed && !firstPasted) return;
  try {
    const current = (await Clipboard.getStringAsync()).replace(/\s+/g, '');
    const matched =
      (trimmed && current === trimmed ? trimmed : null) ??
      (firstPasted && current === firstPasted ? firstPasted : null);
    if (matched) {
      await Clipboard.setStringAsync('');
      rememberCopiedSecretSecondary(matched.slice(0, SECRET_MAX_LENGTH));
    }
  } catch {
    // Best effort only: a failed clear must not break discard. The
    // first-pasted value is the one most likely still on the clipboard, so
    // it keeps sweep/wipe coverage when the read itself failed.
    rememberCopiedSecretSecondary((firstPasted || trimmed).slice(0, SECRET_MAX_LENGTH));
  }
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
  // Ephemeral (web) storage holds the key in memory for the browsing
  // session only — the "already stored" / "saves it to this device" strings
  // must not promise device persistence there, contradicting the
  // session-memory disclosures on this same screen.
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
  // Synchronous mirror of the raw field value: paste-shaped-change
  // detection in `handleSecretChange` and the blur/unmount clipboard
  // backstops read the previous/current value without waiting for a render.
  const secretRef = useRef('');
  // The first value actually pasted into this form (#8, the BYOK mirror):
  // the system clipboard holds it until submit/discard clears it, even
  // after the user edits the field to a corrected value — the current
  // field value alone can then never match (and clear) what the clipboard
  // still contains. Only ever the `SECRET_MAX_LENGTH` slice the field
  // holds (#7): an unbounded clipboard document is never retained here.
  const firstPastedSecretRef = useRef('');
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
  const [error, setErrorState] = useState<ApiError | null>(
    () => useCredentialStore.getState().error
  );
  // Synchronous mirror of the error, written through `setError` only:
  // `onConnect` reads the active Retry-After wait from here (and the
  // store) so it can keep a stable identity across keystrokes instead of
  // closing over the rendered `error`/`trimmed` values (#3).
  const errorRef = useRef<ApiError | null>(error);
  const setError: React.Dispatch<React.SetStateAction<ApiError | null>> = useCallback((next) => {
    const value = typeof next === 'function' ? next(errorRef.current) : next;
    errorRef.current = value;
    setErrorState(value);
  }, []);
  const seededErrorRef = useRef(error);
  // A server Retry-After wait must not be editable away: the ErrorState
  // countdown only ever gated its own button, so the deadline carried by
  // the retained error gates Connect itself. The error is kept on screen
  // (and kept by `handleSecretChange`) for the whole wait. The ticking
  // itself lives in the Connect button leaf (`ConnectButton` /
  // `useRetryWaiting`, gated on focus + app-active like ErrorState's own
  // ticker) so the final-minute per-second wakes re-render that subtree
  // alone — never this root, with its field possibly mid-edit, and never
  // while backgrounded. `onConnect` additionally refuses a submit against
  // a fresh deadline read, so the keyboard path needs no root tick either.
  useEffect(() => {
    // The clipboard-clear error is deliberately NOT cleared here: it is
    // not a shown-once probe verdict but the live retry state for a secret
    // still sitting on the clipboard after a disconnect, whose only
    // manual retry lives on Settings. Clearing it on this mount (the
    // screen disconnect navigates to) destroyed that retry surface, so
    // Settings went back to showing a plain no-key state while the copied
    // secret stayed pasteable. The seeded local copy above still shows it
    // once on this screen; the store copy stays until Settings' retry (or
    // a new connect) settles it.
    //
    // The same exception covers an active server Retry-After wait (#4):
    // clearing the STORE error here disarmed the rate-limit gate on every
    // other surface (Settings' Re-verify re-checks the store error), so
    // merely opening Connect let Settings probe inside the server-named
    // window and earn a fresh full-length 429 — even though this screen's
    // local copy kept gating its own submit for exactly this reason.
    if (
      seededErrorRef.current &&
      seededErrorRef.current.message !== CLIPBOARD_CLEAR_ERROR_MESSAGE &&
      retryAfterRemainingMs(seededErrorRef.current) <= 0
    ) {
      clearError();
    }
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
      if (Platform.OS === 'web') {
        // The form (with its focused field/button) just unmounted: without
        // this, DOM focus falls to <body> and the next Tab restarts at the
        // top chrome. Landing focus on the heading (tabIndex -1, the
        // Disclosure web-focus pattern) keeps keyboard order at the
        // success card's primary action.
        const el = successRef.current as unknown as { focus?: () => void } | null;
        el?.focus?.();
      }
    }
  }, [connectedTier]);

  // Announce the replacement warning when a late-hydrating stored key
  // materialises it above wherever focus already is (the reserved slot
  // prevents the layout shift, but a screen-reader user who has passed the
  // empty slot and landed in the field would otherwise never hear that
  // connecting replaces the stored key). The ref is seeded with the mount
  // profile, so a key already present at mount is not announced — the
  // warning is simply there to be traversed. A profile landing from this
  // screen's own successful connect is skipped (`busyRef` / already on the
  // success branch): the Connected announcement owns that transition.
  const prevProfileRef = useRef(profile);
  useEffect(() => {
    const previousProfile = prevProfileRef.current;
    prevProfileRef.current = profile;
    if (previousProfile === null && profile !== null && !busyRef.current && !connectedTier) {
      say(storedKeyWarning);
    }
  }, [profile, say, storedKeyWarning, connectedTier]);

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
      // Clipboard backstop (the BYOK blur/unmount pattern): a key entered
      // or pasted without a paste-shaped registration — typed char by
      // char, say — is the clipboard-relevant secret to cover once the
      // field leaves the screen, so it still gets the 60s auto-clear and
      // wipe coverage instead of sitting pasteable indefinitely.
      const remainingSecret = secretRef.current.replace(/\s+/g, '').slice(0, SECRET_MAX_LENGTH);
      if (remainingSecret) rememberCopiedSecretSecondary(remainingSecret);
      secretRef.current = '';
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
  // The Retry-After half of the gate lives in the Connect button leaf
  // (which owns the ticking) and in `onConnect`'s fresh deadline read, so
  // this root-level flag — the keyboard-submit gate — needs no timer.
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
          ? 'This does not look like an OpenRouter key. You can still try — OpenRouter has the final say.'
          : ephemeral
            ? LOOKS_VALID_EPHEMERAL
            : LOOKS_VALID_STORED
      );
    }, 350);
    return () => clearTimeout(timer);
  }, [formatState, say, ephemeral]);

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
  const handleSecretChange = useCallback(
    (next: string) => {
      pasteSeqRef.current += 1;
      const sliced = next.slice(0, SECRET_MAX_LENGTH);
      const previous = secretRef.current;
      secretRef.current = sliced;
      setSecret(sliced);
      // A Retry-After error survives an edit: clearing it here let the user
      // re-probe inside the very wait the error named, with the countdown
      // gone. The corrected key can be prepared during the wait; Connect
      // stays disabled (and `onConnect` refuses) until it expires. Every
      // other error still clears on the first correction, as before.
      setError((prev) => (prev && retryAfterRemainingMs(prev) > 0 ? prev : null));
      // Register a pasted secret for clipboard auto-clear/wipe coverage at
      // entry time, not only on a successful connect: a pasted key whose
      // probe then fails (typo, offline, timeout) or that is abandoned via
      // the discard sheet otherwise stays verbatim in the system clipboard
      // indefinitely. The signal is a replacement-shaped change (the BYOK
      // rule): the trimmed value changed, it is not a single-char append to
      // the previous raw value (typing), and it is not a pure deletion
      // (previous starts with next). Char-by-char typing is covered by the
      // blur/unmount backstops instead.
      const trimmedNext = sliced.replace(/\s+/g, '');
      const isPasteShaped =
        trimmedNext &&
        trimmedNext !== previous.replace(/\s+/g, '') &&
        !(sliced.length === previous.length + 1 && sliced.startsWith(previous)) &&
        !previous.startsWith(sliced);
      if (isPasteShaped) {
        rememberCopiedSecretSecondary(trimmedNext.slice(0, SECRET_MAX_LENGTH));
        // First-pasted tracking for the discard compare-clear (#8): the
        // first paste-shaped value is what the clipboard most likely still
        // holds after a later edit, so it is kept until the field is
        // cleared (`clearField`) or the explicit Paste button pastes anew
        // (which resets it directly in `onPaste`). Deliberately no async
        // clipboard-read confirmation here (BYOK confirms re-pastes that
        // way): a second programmatic read on every system paste costs an
        // iOS paste-banner flash per paste for a case the registry's
        // retained-candidate sweep already covers — a re-paste registers
        // its value here (evicting the first paste to a retained candidate),
        // so both stay wipe-covered even when the discard compare can only
        // match the current field value.
        if (!firstPastedSecretRef.current) firstPastedSecretRef.current = trimmedNext;
      }
    },
    [setError]
  );

  // The one way to abandon the field's contents: through
  // `handleSecretChange`, so a slow in-flight clipboard read is always
  // seq-invalidated (a late `Paste` resolution can never resurrect a
  // cleared key), and reveal/capture state resets with it — clearing must
  // not leave an empty-but-revealed field still holding screen-capture
  // protection.
  const clearField = useCallback(() => {
    // The abandoned value's paste tracking dies with it: the next paste
    // starts a fresh first-pasted candidate.
    firstPastedSecretRef.current = '';
    handleSecretChange('');
    captureRequestedRef.current = false;
    captureReleaseRef.current?.();
    captureReleaseRef.current = null;
    setRevealed(false);
    setCaptureBlocked(false);
  }, [handleSecretChange]);

  const onPaste = useCallback(async () => {
    if (busy || busyRef.current) return;
    const seq = ++pasteSeqRef.current;
    try {
      // Reading the clipboard on an explicit tap is the consent case on both
      // platforms — no permission prompt, no polling. An empty or refused
      // read (web prompt denied, nothing copied yet) leaves the field exactly
      // as it was: a dead Paste press must never clear what is already typed.
      // Whitespace-only content (a lone newline off a text file) is empty
      // for this purpose too — trim first and guard on the trimmed value,
      // or a truthy-but-blank paste would silently erase the typed key.
      const pasted = await Clipboard.getStringAsync();
      if (pasteSeqRef.current !== seq || busyRef.current) return;
      const trimmedPaste = pasted.trim();
      if (!trimmedPaste) {
        say('Clipboard is empty — nothing pasted. Type or use your system paste menu.');
        return;
      }
      // Register at paste time (never clobbering an app-copied primary):
      // if the probe then fails or the paste is abandoned, the registry's
      // deadline sweep, discard compare-clear and wipe coverage still
      // blank it instead of leaving the key pasteable indefinitely. Only
      // the `SECRET_MAX_LENGTH` slice is ever registered or retained as
      // the first-pasted candidate (#7): registering the whole clipboard
      // document kept an arbitrarily large unrelated document in memory
      // (and hashed it whole on web) for the registry's retention window,
      // bypassing the cap that bounds the field, the submit and every
      // other registration.
      const pastedSlice = trimmedPaste.slice(0, SECRET_MAX_LENGTH);
      firstPastedSecretRef.current = pastedSlice;
      rememberCopiedSecretSecondary(pastedSlice);
      handleSecretChange(pastedSlice);
    } catch {
      if (pasteSeqRef.current !== seq) return;
      say('Clipboard unavailable — type the key or use your system paste menu.');
    }
  }, [busy, handleSecretChange, say]);

  // Stable across keystrokes (#3): the candidate is read from the
  // synchronous `secretRef` mirror and the wait error from the store /
  // `errorRef` mirror, never the rendered `trimmed`/`error` values — so
  // the Connect button leaf below can be memoized and a typing burst does
  // not re-execute the primary-button subtree per character.
  const onConnect = useCallback(async () => {
    if (busyRef.current) return;
    pasteSeqRef.current += 1;
    Keyboard.dismiss();
    const candidate = secretRef.current.replace(/\s+/g, '');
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
    // Store-level waits are gated here as well as in the button: the
    // keyboard-submit path funnels through this handler, so an active
    // Retry-After wait refuses without probing and keeps the retained
    // error (with its countdown) on screen. Both mirrors are read fresh:
    // the store copy (retained across mounts, e.g. a seeded wait) and
    // this screen's own copy (a rejection from an earlier submit here,
    // which `connect()` deliberately never writes into the store) — a
    // store-only read would let the keyboard path re-probe inside a wait
    // this screen itself earned.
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
      // Secondary slot, never the primary: the pasted key may be a different
      // secret from an earlier in-app copy still sitting in the clipboard
      // under a live primary registration. Registering into the primary
      // would evict that earlier copy's only wipe coverage while the
      // clipboard still holds it; the secondary slot covers this paste
      // alongside it, and `clearCopiedSecretNow` compares both slots.
      rememberCopiedSecretSecondary(candidate);
      firstPastedSecretRef.current = '';
      void clearCopiedSecretNow();
      void haptics.success();
      secretRef.current = '';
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
      // Announce the rejection natively, here (#5): the store delegates
      // announcement of a `connect()`-driven rejection to this screen,
      // but the `ErrorState` it mounts below never announces a first
      // mount on native (its change-detector seeds the mount message),
      // so a TalkBack/VoiceOver user heard only the button re-enable.
      // Native-only: on web the alert block's own DOM mutation is the
      // single speaker, and announcing here too would double-speak.
      if (Platform.OS !== 'web') announce(apiErr.message);
      setError(apiErr);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setConfirmingBusy(false);
      setConfirmingDiscard(false);
    }
  }, [clearError, connect, setError]);

  const handleKeepEditing = useCallback(() => {
    pendingRemoveActionRef.current = null;
    setConfirmingDiscard(false);
    setConfirmingBusy(false);
  }, []);
  const handleDiscardConnect = useCallback(() => {
    // The discard sheet promises the pasted key is cleared from this
    // screen; the clipboard copy must not survive it either. Compare-clear
    // (register + blank only on an exact match) before navigating away.
    void clearPastedKeyFromClipboard(secretRef.current, firstPastedSecretRef.current);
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

  // GET A KEY opens, from the shared hook (`lib/external`): the settlement
  // token orders concurrent row presses (a slow first failure cannot
  // announce or note over a later press's outcome), and `failedDest` makes
  // a failed open *visible* under the rows below — the spoken announcement
  // alone left a sighted user staring at a dead row (the Settings
  // `ExternalFailureNote` shape). `clearOnStart` dismisses the stale note
  // the moment the next attempt starts, as Settings does.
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
          Connect an account
        </Text>
        <Text variant="callout" tone="secondary">
          {guidanceCopy.verdict}
        </Text>
        {/* The Management-consequence warning row, rendered ONLY while
            the management guidance is on screen (#0) — reserving it on the
            default regular path left a permanent blank band between the
            verdict and the field on small phones. Accepting the shift on
            the user-tapped tier flip (the row press is below the field,
            so the pressed row itself never moves) buys that band back.
            While rendered, the slot reserves the row's font-scale-aware
            wrapped height (#6) and the consequence reads as its own
            warning — glyph + warning tone — not as a second sentence of
            marketing verdict in plain secondary text. */}
        {guidanceTier === 'management' ? (
          <ReservedNoticeRow
            testID="connect-management-consequence-slot"
            text={MANAGEMENT_CONSEQUENCE}
            reserveTexts={[MANAGEMENT_CONSEQUENCE]}
          />
        ) : null}
        {/* Reserved slot while a stored key exists or is still hydrating:
            the late-hydration arrival of this warning then swaps into
            space that was already there instead of pushing the field and
            Connect down. Once hydration settles with no stored key the
            slot is not rendered at all, so a genuine first run pays no
            blank height for a warning that cannot come. The reserve is
            sized from the warning's own wrapped height at the current
            font scale (#6), not a fixed line count. */}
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
          onBlur={() => {
            // Registration backstop for a secret typed char by char (no
            // paste-shaped delta): once the field is left, the typed
            // value is the clipboard-relevant secret to cover.
            const trimmedSecret = secretRef.current.replace(/\s+/g, '').slice(0, SECRET_MAX_LENGTH);
            if (trimmedSecret) rememberCopiedSecretSecondary(trimmedSecret);
          }}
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
            {/* Start-aligned inside this left-aligned form via ErrorState's
                own `align="start"` variant (container, alert block, texts
                and retry all lead-align): the centred full-screen
                composition broke the form's left edge, and a container-only
                style override could not un-centre the inner alert block. */}
            {/* No `onRetry` (#1): the Connect primary directly above is
                the single submit/retry control — Settings' account card
                solved this the same way ("the Re-verify button below is
                the single busy/disabled retry control"). Two accent-filled
                primaries for one action (`Connect` + ErrorState's `Try
                again`, both disabled during a Retry-After wait) read as
                competing calls to action on the app's most important
                screen. ErrorState's explanation/wait prose renders
                independently of the button, so nothing is lost. */}
            <ErrorState error={error} compact align="start" busy={busy} />
            {!error.retryable ? (
              <View style={[styles.retryRow, { marginTop: theme.spacing.md }]}>
                <Button
                  label="Clear the key and try another"
                  variant="secondary"
                  onPress={() => {
                    // Through the funnel (`clearField`): bumps the paste
                    // sequence so a slow in-flight clipboard read cannot
                    // resurrect the rejected key, and resets reveal /
                    // capture state with the field.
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
 * The primary Connect action as its own leaf: it owns the Retry-After tick
 * (`useRetryWaiting`, focus/app-active gated, adaptive cadence) so the
 * final-minute per-second wakes re-render this subtree alone instead of
 * the whole form root — including a field the user may be editing — and
 * never fire while backgrounded. While the server wait runs, the hint says
 * why the button is disabled and how long remains (the ErrorState
 * countdown below the button uses the same minute-ceiling format);
 * otherwise it is the storage-aware verify hint from the screen.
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
 * One reserved notice row (warning glyph + caption text) whose floor is
 * the tallest wrapped height any of its `reserveTexts` needs at 360dp
 * under the current font scale (#6) — estimated up front so the first
 * reveal/flip/late-hydration swap cannot shove what sits below, then
 * grown to the MEASURED line count (`onTextLayout`, the Display/TextField
 * measurer precedent) so an estimate beaten by an unlucky word wrap on
 * the real device corrects to the true height instead of overflowing.
 * `text: null` renders the empty reserved band (the still-hydrating
 * stored-key slot). The measured floor only ever grows within a mount:
 * a shorter notice swapping in must not shrink the slot under the
 * content below it.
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

/** GET A KEY reference, rendered below the paste action for every arrival so
 *  field + Connect sit directly under the verdict. Memoized: rebuilt from
 *  stable callbacks and the primitive `failedDest` only, so per-keystroke
 *  renders skip it entirely. */
const GetKeySection = memo(function GetKeySection({
  onOpenRegular,
  onOpenManagement,
  failedDest,
}: {
  onOpenRegular: () => void;
  onOpenManagement: () => void;
  /** Destination of the last failed external open (the hook's `noteKey`,
   *  which here is the destination itself) — its visible half below. */
  failedDest: string | null;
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
      {/* The visible half of a failed open (#8, the Settings
          `ExternalFailureNote` shape): `openExternalLink` already announced
          the destination, but speech-only left a sighted user with a dead
          row and no explanation. Rendered below the group — a note among
          `RowGroup`'s children would take a row divider between the row
          and its own explanation — naming the destination it failed on.
          `failedDest` is that destination here (no per-row `noteKey`:
          each row owns a distinct one). */}
      {failedDest ? (
        <Text variant="caption" tone="warning">
          {`Couldn't open that page — go to ${failedDest} yourself.`}
        </Text>
      ) : null}
    </Section>
  );
});

/** TextField footer: format hint, capture warning, Paste/Show actions.
 *  Memoized on primitives + stable callbacks so a keystroke that changes
 *  none of them skips the footer subtree (and its Button allocations). */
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
  // One reserved notice slot carries whichever notice is current: the
  // off-pattern warning swaps against the one-line hint, and revealing
  // swaps in the keyboard/capture warning. The slot reserves the tallest
  // notice's wrapped height at 360dp under the current font scale (#6 —
  // a fixed three lines under-reserved the longest notice at 1.3x+ and
  // the reveal shoved Paste/Show and Connect down), so none of those
  // swaps push Paste/Show or the Connect button below them at the moment
  // the user reaches for Connect. Priority while revealed:
  // capture+keyboard, then format+keyboard, then keyboard alone; the
  // format hint is the only casualty, and only while the key is shown.
  // The non-warning lines branch on ephemeral storage (#2): web holds the
  // key in memory only, so "saved/stored" must never be promised there.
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
  const fontScale = useDisplayFontScale();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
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
          // `borderElevated` (the lifted-surface outline) plus the card
          // elevation shadow in light: plain `border` on `surface` over
          // the Screen plane was ~1.03:1 in dark and ~1.02:1 in light, so
          // the two-word choice the flow hinges on read as loose text.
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
        {/* Two-line floor for both tiers, scaled by font scale (#6): the
            regular title wraps at 360dp (and both wrap at raised font
            scales), so reserving two bodyStrong lines — scaled, since a
            real wrapped line at 2x is twice the token height — keeps the
            sibling cards equal height, the gap keeps the title clear of
            the pill, and the pill's top margin aligns it to the first
            title line instead of the midpoint of a two-line title. */}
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
 * A can/cannot line. The glyph carries the meaning for sighted users, not
 * just colour: a check for the granted fact (never a plus — plus reads as
 * "add", not "granted", the house rule Settings' FactList states); for
 * assistive tech the line is one stop whose label states it in words
 * ("Available:" / "Not available:") with the glyph hidden (#9). Memoized
 * like its sibling fragments: props are primitives that change only with
 * the guidance tier, so an open disclosure must not re-render both rows
 * (and their SymbolViews) on every keystroke.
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
  // One accessible stop (#9, the Settings FactList shape): the whole line
  // reads as "Available: …" / "Not available: …" so a screen-reader user
  // hears the granted/refused meaning in words — colour + glyph alone left
  // the close line reading as a bare sentence with no refusal. The glyph
  // is decorative-hidden (native + web mirrors) so it cannot become its
  // own stop or speak a glyph name beside the label.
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
        // Web focus landing (see the success effect): -1 keeps the heading
        // out of the tab order but programmatically focusable, so focus
        // moves here instead of falling to <body> when the form unmounts.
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
