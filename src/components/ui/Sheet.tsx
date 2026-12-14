/**
 * The bottom sheet.
 *
 * Built on the platform `Modal`, so it inherits the system focus, escape and
 * back-button behaviour instead of re-implementing it. The scrim is a real
 * dismiss target and every control inside is labelled.
 *
 * One component rather than one per screen: the keys, BYOK, guardrails and
 * key-detail screens each carried a near-identical private copy, and the
 * copies had already drifted — one had no keyboard avoidance, one had no close
 * button, and all four put their bottom row of buttons under the home
 * indicator. The layout rules a sheet has to get right live here:
 *
 *   - The sheet covers the whole window (`statusBarTranslucent` and
 *     `navigationBarTranslucent`, which Android needs together), so it reads
 *     the root safe-area insets and pads its own bottom edge by
 *     `insets.bottom`. A sheet is the one surface in the app that touches the
 *     bottom of the screen with no bar beneath it.
 *   - The sheet is capped at 92 % of the window and **shrinks** to fit: the
 *     body is a `ScrollView` with `flexShrink: 1`, so a long form scrolls
 *     inside the sheet instead of pushing the title off the top. A percentage
 *     `maxHeight` on the body, which is what the copies had, resolves to
 *     nothing inside an auto-height column and capped nothing.
 *   - On iOS the keyboard is avoided with padding, which the 92 % cap includes,
 *     so the body shrinks and keeps the focused field and the submit row in
 *     view. Android resizes the window for the keyboard on its own.
 *
 * Accessibility contract:
 *   - The scrim is hidden from assistive technology entirely (it used to be
 *     the first, invisible "Close" stop in focus order, duplicating the X).
 *     Sighted tap still dismisses; AT users dismiss via the labelled X,
 *     Escape, or hardware back.
 *   - The sheet panel is modal (`accessibilityViewIsModal` on iOS,
 *     `accessibilityModal` on web) so focus is confined to it, and on open
 *     the header is announced programmatically — platform-split, because
 *     RN's `setAccessibilityFocus` is iOS-only (on Android it is an empty
 *     stub, so TalkBack focus simply lands wherever the Modal puts it and
 *     the title is *announced* instead; no first field is auto-focused, so
 *     no keyboard pops in on confirm sheets that have no field). On iOS the
 *     focus call targets the title/subtitle group, a real accessibility
 *     element with the `header` role. On web the Modal focus trap lands on
 *     the first programmatically-focusable descendant in DOM order — the
 *     panel renders before the scrim (see the focus-trap note below), so
 *     that is the Close button, and the scrim is `tabIndex={-1}` +
 *     `aria-hidden` so it is neither tabbable nor announced. Because that
 *     trap landing is context-free ("Close, button" with no sheet identity
 *     or subtitle consequence), web announces the composed title/subtitle
 *     through `announce` (the live region; `announceForAccessibility` is an
 *     RNW stub) in the same `onShow` move, mirroring Android — the trap
 *     keeps focus where it is, the announcement supplies the context.
 *   - `onBackRequest` is distinct from `onRequestClose`: the Modal callback
 *     (Android hardware/predictive back) routes to `onBackRequest` when one
 *     is supplied — wizard/dirty sheets step back or confirm instead of
 *     discarding — while scrim and X always mean "close" via
 *     `onRequestClose`. While `dismissible` is false (a mutation is in
 *     flight) dismissal stays blocked, but the back callback routes to
 *     `onBlockedBack` when supplied so the blocked press is announced
 *     instead of silently swallowed; the same Modal callback covers web
 *     Escape, and scrim taps while blocked route to that same handler
 *     rather than going dead.
 *   - Width is capped at the house measure (640 pt, the same cap `Screen`
 *     applies): the host centres the panel and the panel itself is
 *     `width: '100%', maxWidth: 640`, so on tablet/desktop web the panel —
 *     header included — stays centred instead of stretching edge-to-edge.
 *     Scrim paints full-window behind it. The ScrollView body gets a second
 *     inner cap of the same 640 (`maxWidth` + centred wrapper) so the form
 *     measure holds even though ScrollView content-container sizing is not
 *     something to lean `alignSelf`/`maxWidth` on.
 *   - `secure` sheets (a raw secret is about to be revealed inside them):
 *     the primitive acquires a hold on the shared ref-counted
 *     screen-capture guard (`lib/screenCapture`, which awaits
 *     `preventScreenCaptureAsync()` before resolving) and then REMOUNTS
 *     the `Modal` (epoch key). RN's Android `ReactModalHostView` samples
 *     `FLAG_SECURE` on the activity window only when the dialog is created,
 *     and `preventScreenCaptureAsync` only sets that activity flag — a
 *     dialog that already exists (the create form, opened long before the
 *     reveal) never picks it up, so screenshots captured the plaintext
 *     dialog window despite the activity flag being set. Remounting after
 *     the flag is set makes the new dialog sample it. Three things keep
 *     that remount from hurting the user who is mid-reveal:
 *       · **No plaintext frame in the old dialog.** While `secure` is set
 *         but engagement (prevent + remount) has not landed, the body
 *         renders *nothing* — the caller's reveal commits in the same
 *         render that flips `secure`, and without the gate that commit
 *         paints the secret inside the still-unprotected window for at
 *         least one frame.
 *       · **No focus/announcement theft.** The remount's `onShow` is a
 *         second presentation of a sheet the user is already inside, so
 *         the header focus/announce move fires only for the *first*
 *         presentation of each showing; a caller's own post-reveal move
 *         (keys announces + focuses its warning) is never overridden or
 *         doubled by the remount.
 *       · **Scroll survives — unless the caller reset it.** The body
 *         ScrollView's offset is tracked and restored into the remounted
 *         ScrollView, so an in-place Show/Hide toggle on a long form does
 *         not jump home. The tracked offset is keyed to `resetKey`,
 *         though: a `resetKey` change is the caller's explicit
 *         start-at-top (the ScrollView remounts at offset 0), so the
 *         offset is stamped with the `resetKey` it was captured under
 *         and the restore only applies it when that stamp still matches
 *         the current `resetKey` — a reveal that flips `resetKey` and
 *         `secure` together (keys create → "shown once") must open at
 *         the top, never resurrected to the deep form offset the user
 *         scrolled to while filling it in.
 *         Capture is also gated: non-secure sheets get no `onScroll`
 *         stream at all (only the cheap end-of-drag/momentum events, so
 *         a later flip-to-secure still has the pre-flip offset) and an
 *         undefined `scrollEventThrottle`, so no scroll events bridge to
 *         JS at all for an offset nobody reads; secure sheets stream at
 *         16 ms.
 *     The epoch resets in the Modal `onDismiss` wrapper (not on the
 *     `visible` flip, which would interrupt the slide-out), so the
 *     *next* presentation of a long-lived sheet slides again instead of
 *     losing its animation forever after the first reveal.
 *     Engagement goes through that same ref-counted guard:
 *     `preventScreenCaptureAsync` (Android `FLAG_SECURE`; iOS secure
 *     canvas) and the iOS app-switcher blur engage with the first hold
 *     and are torn down only when the last hold goes, so this sheet's
 *     release on cleanup can never clear protection still owed to a
 *     stacked money-route or secret hold (or theirs under this sheet),
 *     and a cleanup landing before engagement resolves releases the
 *     moment the hold arrives instead of leaking it. A failed engage
 *     still remounts (harmless) and lets the caller's own
 *     blocked/unblocked copy carry the disclosure. Engagement *resolving*
 *     is likewise not proof of full coverage — `acquire…` resolves a noop
 *     on web and resolves with only the recents blur missing after an iOS
 *     app-switcher failure — so the primitive reports the settled gap
 *     through `onSecureChange` (and re-exports `hasCaptureProtectionGap` /
 *     `captureProtectionGaps`) for callers that reconcile their own
 *     blocked/unblocked copy, exactly as connect/BYOK/keys do after their
 *     own awaited acquires.
 *
 * Web focus-trap note: RNW's `ModalFocusTrap` `focus()`s the FIRST element
 * in DOM order that accepts programmatic focus — `tabIndex={-1}` elements
 * included. The scrim therefore renders AFTER the panel in the tree (panel
 * carries `zIndex` so it still paints above the full-window scrim): the
 * trap's first descendant is the panel's Close button, never the scrim.
 * The scrim additionally carries `tabIndex={-1}` (out of tab order) and
 * web `aria-hidden` (`accessibilityElementsHidden` is not mapped by RNW).
 */

import React, { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  AccessibilityInfo,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  findNodeHandle,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  acquireScreenCaptureProtection,
  captureProtectionGaps,
  hasCaptureProtectionGap,
  type CaptureProtectionGaps,
} from '../../lib/screenCapture';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Spacing, type Theme } from '../../theme/tokens';
import { IconButton } from './Button';
import { RowClose } from './Icon';
import { announce } from './States';
import { Text } from './Text';

/**
 * Horizontal padding inside the sheet panel (`paddingHorizontal` below) —
 * the single source of truth for it. The keys screen's reveal chunking
 * (`src/app/(tabs)/keys.tsx` `revealedChunkSize`) subtracts this exact
 * token (×2) from the sheet width when sizing the hand-copyable
 * revealed-key lines, so a change to the panel padding here cannot
 * silently corrupt that arithmetic by drifting from a duplicated
 * `Spacing.lg` in the keys screen.
 */
export const SHEET_PANEL_PADDING_X = Spacing.lg;

/**
 * Re-exported so a `secure`-sheet consumer reconciling its own copy only
 * imports from this primitive (`../Sheet`) — the same entry points
 * connect/BYOK/keys use directly from `lib/screenCapture`.
 */
export { captureProtectionGaps, hasCaptureProtectionGap };
export type { CaptureProtectionGaps };

/**
 * Settle outcome of a `secure` sheet's capture-protection engagement,
 * delivered via `onSecureChange`. `engaged` means the gate lifted (the
 * body may render) — it does NOT mean coverage is complete: `hasGap` is
 * the reconciled verdict (`false` only when both screenshot and
 * app-switcher surfaces are blocked). Web always settles with a gap (the
 * acquire resolves a noop — no native flag exists there), as does iOS
 * when the app-switcher engage fails under an engaged `prevent…`.
 */
export interface SheetSecureState {
  engaged: boolean;
  hasGap: boolean;
  gaps: CaptureProtectionGaps;
}

export interface SheetProps {
  visible: boolean;
  onRequestClose: () => void;
  /**
   * Hardware/predictive back handler (the Modal `onRequestClose`). Distinct
   * from `onRequestClose`: scrim/X call the close handler, back calls this.
   * Wizard sheets step back a step here; dirty sheets confirm discard.
   * Falls back to `onRequestClose` when unset.
   */
  onBackRequest?: () => void;
  /**
   * Blocked-back handler, invoked from the Modal callback (Android
   * hardware/predictive back, web Escape) while `dismissible` is false.
   * Dismissal stays blocked; this only surfaces the attempt (typically an
   * announcement that a mutation is still pending) instead of swallowing
   * the press silently. When unset, Sheet announces a generic
   * still-in-progress message itself (throttled, so a held/repeated back
   * cannot spam the announcer), and the same handler backs the Close
   * button while blocked. Ignored while `dismissible` is true.
   */
  onBlockedBack?: () => void;
  /**
   * Fired by the Modal after dismissal completes (the slide-out has
   * finished and the underlying screen is presented again). The moment to
   * return accessibility focus to the row that invoked the sheet — doing
   * it from the close handler races the still-presented dialog window.
   * Chained *after* `returnFocus` (see below), so a caller handler that
   * consumes/clears its own invoker ref cannot starve the focus return.
   */
  onDismiss?: () => void;
  /**
   * Where accessibility focus returns when the sheet finishes dismissing:
   * the invoker (button/row) that opened it, held in a ref the caller
   * already maintains for the invoker. Applied in the Modal `onDismiss`
   * wrapper, before `onDismiss`: iOS moves focus
   * (`setAccessibilityFocus`), Android announces `label` (the iOS-only
   * focus stub cannot move TalkBack focus), web announces `label` and
   * best-effort DOM-focuses the target. Without this, dismissing a sheet
   * drops VoiceOver at the first element of the underlying screen and
   * the user re-traverses from the top. `label` should name the invoker
   * as its own accessibility label reads (e.g. "Create key").
   */
  returnFocus?: { ref: RefObject<unknown>; label?: string };
  /**
   * When false the scrim, the X and the Android back button stop dismissing.
   * Used while a mutation is in flight, where a dismissal would drop the only
   * copy of a raw key with the server-side object already created.
   */
  dismissible?: boolean;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  testID?: string;
  /** Remounts the body ScrollView (scroll reset) when this changes. */
  resetKey?: string | number;
  /**
   * A raw secret is (about to be) revealed inside this sheet. Engages
   * screen-capture protection in the primitive and remounts the Modal
   * after the platform flag is set, so the Android dialog window itself
   * is created `FLAG_SECURE` (see the module note). Flip it together with
   * the form→reveal swap. While engagement is pending the body renders
   * nothing (no plaintext frame in the old, unprotected dialog); the
   * remount restores body scroll and does not re-fire the header
   * focus/announce move.
   */
  secure?: boolean;
  /**
   * Fired once per `secure` engagement, after it settles (resolve *or*
   * reject — a failed engage still lifts the gate and remounts), with
   * the reconciled capture gap at that moment. This is how a caller that
   * relies on the primitive's own engage (rather than awaiting its own
   * `acquireScreenCaptureProtection()` first, as connect/BYOK/keys do)
   * learns to warn: web settles with `hasGap: true` (noop acquire), and
   * iOS settles with a gap when only the app-switcher blur failed.
   * Not fired for non-secure sheets, nor on disengage/unmount — the
   * caller owns `secure`/`visible` and clears its state with them. A
   * cleanup landing before the settle suppresses the call entirely.
   */
  onSecureChange?: (state: SheetSecureState) => void;
}

/**
 * The default blocked-dismissal announcement (`!dismissible` and no
 * caller `onBlockedBack`): the press must *say* something — hardware
 * back / Escape / a Close tap during a pending mutation otherwise reads
 * exactly like a hung sheet. Generic on purpose; callers that know what
 * is pending (`Saving the cap…`, `Still connecting…`) pass `onBlockedBack`
 * with the specific copy. Routed through `announce` (States) so web —
 * where `announceForAccessibility` is an empty stub and Escape would
 * otherwise stay silent — speaks via the live region too.
 */
const BLOCKED_BACK_MESSAGE = 'Still finishing — wait for it to complete';
/** The Close button's blocked `accessibilityHint` is this same sentence —
 *  one wording for one state, not a synonym the user hears back-to-back. */
/** Minimum gap between repeated blocked-back announcements. */
const BLOCKED_BACK_ANNOUNCE_THROTTLE_MS = 2_000;

/**
 * The sheet's elevation token (light: a real shadow + Android elevation;
 * dark: deliberate zeros — shadow cannot separate near-black surfaces, so
 * the lifted `surfaceElevated` fill and border do the work there).
 */
function elevatedShadow(theme: Theme): ViewStyle {
  return theme.elevation.sheet;
}

export function Sheet({
  visible,
  onRequestClose,
  onBackRequest,
  onBlockedBack,
  onDismiss,
  returnFocus,
  dismissible = true,
  title,
  subtitle,
  children,
  testID,
  resetKey,
  secure = false,
  onSecureChange,
}: SheetProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const insets = useSafeAreaInsets();
  // Bumped once capture protection engages so the Modal remounts and its
  // Android dialog is recreated sampling `FLAG_SECURE` (module note).
  // Reset to 0 in the Modal `onDismiss` wrapper (below) — never on the
  // `visible` flip, which would kill the slide-out mid-animation — so a
  // later presentation of a long-lived sheet slides again instead of
  // inheriting `animationType: 'none'` forever after its first reveal.
  const [secureEpoch, setSecureEpoch] = useState(0);
  // True only between engagement landing (prevent awaited + epoch bumped,
  // in the same commit, so the new dialog is created after the activity
  // flag is set) and the next `secure`/`visible` drop. While `secure` is
  // set and this is false the body renders nothing: the caller's reveal
  // commits in the very render that flips `secure`, and rendering it in
  // the still-unprotected dialog — even for one frame before the remount
  // lands — puts plaintext on screen where a screenshot/recording can
  // catch it (module note).
  const [secureEngaged, setSecureEngaged] = useState(false);
  // Adjust-during-render (React's prev-props pattern): dropping `secure`
  // or hiding must disengage *in the same commit*, or a later re-show
  // within this mount would render revealed children (stale `true`)
  // into a fresh dialog before the re-engagement bump lands.
  const [prevSecureVisible, setPrevSecureVisible] = useState({ secure, visible });
  if (prevSecureVisible.secure !== secure || prevSecureVisible.visible !== visible) {
    setPrevSecureVisible({ secure, visible });
    if (!secure || !visible) setSecureEngaged(false);
  }

  // Latest `onSecureChange` for the settle notification below: read
  // through a ref (refreshed every commit) so a caller passing a fresh
  // closure per render neither re-engages protection (it is not an
  // effect dependency) nor misses the settle call with a stale handler.
  const onSecureChangeRef = useRef(onSecureChange);
  useEffect(() => {
    onSecureChangeRef.current = onSecureChange;
  });

  useEffect(() => {
    if (!secure || !visible) return;
    let cancelled = false;
    let release: (() => void) | null = null;
    void (async () => {
      try {
        release = await acquireScreenCaptureProtection();
      } catch {
        release = null;
        // Protection unavailable: still remount (harmless) and report the
        // gap below so the caller's own copy carries the disclosure.
      }
      if (cancelled) {
        // Cleanup landed while the engage was in flight: hand the hold
        // straight back instead of leaking it, and never bump the epoch
        // into a sheet that is already gone.
        release?.();
        return;
      }
      // One commit: epoch bump (remount into a dialog that now samples
      // the flag just set) + engaged (body may finally render). The
      // guard engages the iOS app-switcher blur with its first hold
      // (inside the acquire above), so there is no separate
      // app-switcher call here to pair — or to leak.
      setSecureEpoch((epoch) => epoch + 1);
      setSecureEngaged(true);
      // Reconcile the gap at settle time (module note): a resolved
      // acquire is not full coverage — web's noop and an iOS
      // app-switcher failure both resolve, and a rejected engage lands
      // here too with nothing blocked. Snapshot both verdicts in this
      // same tick (no await between) and hand them to the caller.
      onSecureChangeRef.current?.({
        engaged: true,
        hasGap: hasCaptureProtectionGap(),
        gaps: captureProtectionGaps(),
      });
    })();
    return () => {
      cancelled = true;
      // Release only this sheet's hold. The guard tears the platform
      // flags down (app-switcher blur, then `allow…`) when the last
      // stacked hold goes, so this cleanup can never clear protection
      // still owed to an underlying money-route/secret surface — and
      // never fires a platform release for an engage that never landed.
      release?.();
    };
  }, [secure, visible]);
  // The title/subtitle group — a real accessibility element (`accessible`
  // with the `header` role), so VoiceOver has something to land on. (A plain
  // View is not an accessibility element on iOS, so focusing the header row
  // was a no-op; the title Text alone was better but left the subtitle a
  // separate stop and the group unannounced.) The Close button stays a
  // sibling stop outside the group, so nothing is grouped away.
  const headerRef = useRef<View>(null);

  // Move to the header when the Modal has *presented* (`onShow`, fired at
  // presentation end), not the instant `visible` flips — focusing mid-slide
  // races the presentation. Platform-split: `setAccessibilityFocus` is
  // iOS-only in RN (an empty stub on Android), so Android announces the
  // composed `title. subtitle` string instead (`TYPE_ANNOUNCEMENT`, parity
  // with the iOS header label) and TalkBack's initial focus is wherever
  // the Modal lands it. Web's focus trap lands on the Close button (the
  // first focusable descendant — module note), which says nothing about
  // which sheet opened or what its subtitle warns; web therefore
  // announces the same composed string through `announce` (the live
  // region — `announceForAccessibility` is an RNW stub) alongside the
  // trap's landing, mirroring Android. The heading is deliberately not
  // DOM-focused instead: racing the trap for focus would be fragile, and
  // the announcement achieves parity without moving focus.
  const focusTitle = () => {
    if (Platform.OS === 'ios') {
      const node = headerRef.current ? findNodeHandle(headerRef.current) : null;
      // Fall back to the component instance itself where findNodeHandle has
      // no native tag for it (test renderer); RN accepts either form.
      const target = node ?? headerRef.current;
      if (target != null) {
        AccessibilityInfo.setAccessibilityFocus(target as never);
      }
    } else if (Platform.OS === 'android') {
      AccessibilityInfo.announceForAccessibility(subtitle ? `${title}. ${subtitle}` : title);
    } else if (Platform.OS === 'web') {
      announce(subtitle ? `${title}. ${subtitle}` : title);
    }
  };

  // Whether the header move already fired for this showing. The secure
  // remount presents a *second* Modal `onShow` for the same showing;
  // re-firing there steals focus back to the title (iOS) or double-
  // announces title+subtitle (Android) over whatever the caller — or
  // the user's own navigation inside the sheet — did after the reveal.
  // Reset when the sheet hides (effect below + `handleDismiss`), so each
  // fresh presentation focuses exactly once. If engagement lands before
  // the first `onShow` at all, the flag is still false and the remount's
  // `onShow` performs the one legitimate move.
  const headerFocusedRef = useRef(false);
  useEffect(() => {
    if (!visible) headerFocusedRef.current = false;
  }, [visible]);

  const handleShow = () => {
    if (headerFocusedRef.current) return;
    headerFocusedRef.current = true;
    focusTitle();
  };

  // Return focus to the invoker on dismiss (the `returnFocus` prop):
  // iOS moves VoiceOver focus, Android announces the invoker's label
  // (`setAccessibilityFocus` is an iOS-only stub there), web announces
  // and best-effort DOM-focuses. Mirrors the workspaces budget-editor
  // pattern this generalises.
  const restoreReturnFocus = () => {
    const target = returnFocus?.ref.current;
    if (target == null) return;
    if (Platform.OS === 'ios') {
      const node = findNodeHandle(target as never) ?? target;
      AccessibilityInfo.setAccessibilityFocus(node as never);
    } else {
      if (returnFocus?.label) announce(returnFocus.label);
      if (Platform.OS === 'web') {
        try {
          const node = findNodeHandle(target as never) as unknown as {
            focus?: () => void;
          } | null;
          node?.focus?.();
        } catch {
          // Native announcer already ran; DOM focus is best-effort here.
        }
      }
    }
  };

  // Body scroll tracking for the secure remount: the remounted
  // ScrollView starts at the top, and an in-place reveal toggle on a
  // long form must not teleport the user back there. The handler is a
  // memoized ref-write (a fresh closure per render churned the
  // ScrollView prop on every keystroke of the forms this scrolls) whose
  // only dependency is `resetKey`, which it stamps alongside the offset:
  // the restore applies the offset only when the stamp still matches the
  // current `resetKey`, so a `resetKey` change — the caller's explicit
  // start-at-top, whose remounted ScrollView fires no scroll event to
  // overwrite the ref — discards the previous body's offset instead of
  // resurrecting it (the keys reveal opening scrolled to the deep form
  // offset, past the "shown once" warning). The handler is wired two
  // ways (see the ScrollView below): secure sheets stream `onScroll`
  // throttled at 16 ms — continuous capture, so a reveal tap landing
  // during momentum still restores near-exactly — while non-secure
  // sheets get no `onScroll` stream at all and an undefined
  // `scrollEventThrottle` (the tracked offset is only ever read by the
  // secure-remount restore, and opting a ScrollView into JS scroll
  // events costs ~60 native→JS payloads/sec through every fling on the
  // low-end phones this targets). Non-secure sheets still record the resting offset
  // via `onScrollEndDrag` + `onMomentumScrollEnd` (two events per
  // fling, not sixty), so a flip-to-secure reveal (BYOK's eye toggle)
  // keeps its pre-flip position; a flip that also changes `resetKey`
  // (keys create → reveal) discards it via the stamp check. Reset on
  // dismiss so a later presentation starts at the top as usual.
  const bodyScrollRef = useRef<ScrollView>(null);
  const bodyScrollOffsetRef = useRef(0);
  const bodyScrollKeyRef = useRef(resetKey);
  const handleBodyScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      bodyScrollKeyRef.current = resetKey;
      bodyScrollOffsetRef.current = event.nativeEvent.contentOffset.y;
    },
    [resetKey]
  );
  useEffect(() => {
    if (secureEpoch > 0 && visible) {
      // A changed `resetKey` is an explicit start-at-top and wins over
      // the remount restore: an offset stamped under any other key is
      // the previous body's, so restore 0 (the new ScrollView's own
      // starting position) rather than resurrecting it.
      const y = bodyScrollKeyRef.current === resetKey ? bodyScrollOffsetRef.current : 0;
      bodyScrollRef.current?.scrollTo({ y, animated: false });
    }
  }, [secureEpoch, visible, resetKey]);

  // Modal `onDismiss` wrapper (fires after dismissal completes — the
  // underlying screen is presented again, so focus moves are safe here
  // and the secure epoch can reset without disturbing the slide-out).
  const handleDismiss = () => {
    setSecureEpoch(0);
    setSecureEngaged(false);
    headerFocusedRef.current = false;
    bodyScrollOffsetRef.current = 0;
    bodyScrollKeyRef.current = resetKey;
    restoreReturnFocus();
    onDismiss?.();
  };

  // Blocked dismissal (mutation in flight): announce, throttled, when the
  // caller supplies no handler, so back/Escape/Close never reads as a
  // hang. A caller handler keeps its specific copy and fires per press.
  const lastBlockedBackAtRef = useRef(0);
  const announceBlockedBack = () => {
    const now = Date.now();
    if (now - lastBlockedBackAtRef.current < BLOCKED_BACK_ANNOUNCE_THROTTLE_MS) return;
    lastBlockedBackAtRef.current = now;
    announce(BLOCKED_BACK_MESSAGE);
  };
  const handleBlockedBack = onBlockedBack ?? announceBlockedBack;

  const handleBack = !dismissible ? handleBlockedBack : (onBackRequest ?? onRequestClose);

  return (
    <Modal
      // Epoch key: remounting recreates the Android dialog (see `secure`).
      key={secureEpoch}
      visible={visible}
      transparent
      // A secure remount swaps content in place — no second slide-up.
      animationType={reduceMotion || secureEpoch > 0 ? 'none' : 'slide'}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={handleBack}
      onShow={handleShow}
      onDismiss={handleDismiss}
      testID={testID}
    >
      <View style={styles.root}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.host}
        >
          <View
            accessibilityViewIsModal
            // Web-only modal trait; RN's native types do not declare it, and
            // react-native-web maps it to aria-modal. Spread so the prop is
            // absent (not false) on native.
            {...(Platform.OS === 'web' ? { accessibilityModal: true } : null)}
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                // `borderElevated`, not the weakest `border`: the sheet sits
                // above `surface`, and in dark the plain border is 1.03:1
                // on the elevated fill — effectively no outline at all.
                borderColor: theme.colors.borderElevated,
                borderWidth: theme.hairline,
                borderTopLeftRadius: theme.radius.xl,
                borderTopRightRadius: theme.radius.xl,
                paddingTop: theme.spacing.lg,
                paddingHorizontal: SHEET_PANEL_PADDING_X,
                paddingBottom: Math.max(insets.bottom, theme.spacing.lg),
                gap: theme.spacing.md,
              },
              elevatedShadow(theme),
            ]}
          >
            <View style={[styles.header, { gap: theme.spacing.md }]}>
              <View
                ref={headerRef}
                accessible
                accessibilityRole="header"
                accessibilityLabel={subtitle ? `${title}. ${subtitle}` : title}
                style={styles.title}
              >
                <Text variant="headline">{title}</Text>
                {subtitle ? (
                  <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
                    {subtitle}
                  </Text>
                ) : null}
              </View>
              {/* While `!dismissible` the X stays *enabled-but-intercepted*
                  (routed to the blocked handler, with a hint saying why):
                  a truly disabled button receives no press at all, so the
                  tap would be silent and indistinguishable from a hang.
                  The trade is the disabled look/state — the hint carries
                  the explanation assistive tech would have read from it. The
                  glyph is the static `RowClose` stroke, not a SymbolView
                  `close`: a Modal suppresses native mounting while invisible,
                  so a font-loaded glyph would pop in late on the first open
                  (worst on low-end Android) — the static stroke paints
                  immediately on every presentation. */}
              <IconButton
                label="Close"
                accessibilityHint={!dismissible ? BLOCKED_BACK_MESSAGE : undefined}
                onPress={!dismissible ? handleBlockedBack : onRequestClose}
              >
                <RowClose size={18} tone="secondary" />
              </IconButton>
            </View>
            <ScrollView
              key={resetKey}
              ref={bodyScrollRef}
              // `onScroll` stream ONLY for secure sheets (the only readers
              // of the tracked offset), throttled at 16 ms, with an
              // undefined throttle for non-secure sheets so their scroll
              // events never bridge to JS for the unread ref; every sheet
              // records its resting offset on drag/momentum end so a
              // flip-to-secure reveal can still restore it. Non-secure
              // bodies pay no per-frame JS scroll events while typing or
              // flinging (see the tracking note above).
              onScroll={secure ? handleBodyScroll : undefined}
              onScrollEndDrag={handleBodyScroll}
              onMomentumScrollEnd={handleBodyScroll}
              scrollEventThrottle={secure ? 16 : undefined}
              style={styles.body}
              contentContainerStyle={{ paddingBottom: theme.spacing.xs }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/* Inner measure wrapper: the panel cap bounds the header, this
                  bounds the body at the same 640 pt (`Screen` parity) without
                  relying on content-container `alignSelf`/`maxWidth`. */}
              <View style={[styles.bodyInner, { gap: theme.spacing.lg }]}>
                {/* Secure gate (module note): no revealed children at all
                    until prevent + remount have landed, so no plaintext
                    frame can paint inside the old unprotected dialog. */}
                {secure && !secureEngaged ? null : children}
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
        {/* Scrim LAST in the tree (module note): RNW's ModalFocusTrap lands
            on the first programmatically-focusable descendant, so the panel
            (zIndex above) must precede the scrim in DOM order. Paint order
            is unaffected — the host's zIndex keeps the panel on top. */}
        {/* While `!dismissible` the scrim routes to the blocked handler
            exactly like the X/back do (never silent, never dismissing):
            it is the largest dismissal target on screen, so a dead tap
            there during a pending mutation read as a hung sheet. It is
            AT-hidden, so routing the press costs nothing there. */}
        <Pressable
          testID={testID ? `${testID}-scrim` : undefined}
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={dismissible ? onRequestClose : handleBlockedBack}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          focusable={false}
          {...(Platform.OS === 'web'
            ? ({ tabIndex: -1, 'aria-hidden': true } as Record<string, unknown>)
            : null)}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  // Width cap lives on the panel (not this host): the host spans the window
  // only to centre it, so the scrim behind stays full-window. `zIndex`
  // keeps the panel painted/tappable above the later-rendered scrim.
  host: { maxHeight: '92%', width: '100%', alignItems: 'center', zIndex: 1 },
  sheet: { borderBottomWidth: 0, flexShrink: 1, width: '100%', maxWidth: 640, alignSelf: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { flex: 1 },
  // Grows to its content and shrinks under the 92 % cap, which is what makes
  // a short confirm sheet short and a long form scrollable.
  body: { flexGrow: 0, flexShrink: 1 },
  bodyInner: { maxWidth: 640, width: '100%', alignSelf: 'center' },
});
