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
 *     `aria-hidden` so it is neither tabbable nor announced.
 *   - `onBackRequest` is distinct from `onRequestClose`: the Modal callback
 *     (Android hardware/predictive back) routes to `onBackRequest` when one
 *     is supplied — wizard/dirty sheets step back or confirm instead of
 *     discarding — while scrim and X always mean "close" via
 *     `onRequestClose`. While `dismissible` is false (a mutation is in
 *     flight) dismissal stays blocked, but the back callback routes to
 *     `onBlockedBack` when supplied so the blocked press is announced
 *     instead of silently swallowed; the same Modal callback covers web
 *     Escape.
 *   - Width is capped at the house measure (640 pt, the same cap `Screen`
 *     applies): the host centres the panel and the panel itself is
 *     `width: '100%', maxWidth: 640`, so on tablet/desktop web the panel —
 *     header included — stays centred instead of stretching edge-to-edge.
 *     Scrim paints full-window behind it. The ScrollView body gets a second
 *     inner cap of the same 640 (`maxWidth` + centred wrapper) so the form
 *     measure holds even though ScrollView content-container sizing is not
 *     something to lean `alignSelf`/`maxWidth` on.
 *   - `secure` sheets (a raw secret is about to be revealed inside them):
 *     the primitive awaits `preventScreenCaptureAsync()` and then REMOUNTS
 *     the `Modal` (epoch key). RN's Android `ReactModalHostView` samples
 *     `FLAG_SECURE` on the activity window only when the dialog is created,
 *     and `preventScreenCaptureAsync` only sets that activity flag — a
 *     dialog that already exists (the create form, opened long before the
 *     reveal) never picks it up, so screenshots captured the plaintext
 *     dialog window despite the activity flag being set. Remounting after
 *     the flag is set makes the new dialog sample it. The remount loses
 *     ScrollView scroll — acceptable precisely because `secure` flips at a
 *     form→reveal swap. `enableAppSwitcherProtectionAsync` is also engaged
 *     while secure (iOS recents blur; on Android `FLAG_SECURE` already
 *     covers the recents snapshot). Release on cleanup is idempotent
 *     (`clearFlags` / flag clear), so a caller that also prevents/allows
 *     around its reveal does not fight the primitive.
 *
 * Web focus-trap note: RNW's `ModalFocusTrap` `focus()`s the FIRST element
 * in DOM order that accepts programmatic focus — `tabIndex={-1}` elements
 * included. The scrim therefore renders AFTER the panel in the tree (panel
 * carries `zIndex` so it still paints above the full-window scrim): the
 * trap's first descendant is the panel's Close button, never the scrim.
 * The scrim additionally carries `tabIndex={-1}` (out of tab order) and
 * web `aria-hidden` (`accessibilityElementsHidden` is not mapped by RNW).
 */

import * as ScreenCapture from 'expo-screen-capture';
import React, { useEffect, useRef, useState } from 'react';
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
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import type { Theme } from '../../theme/tokens';
import { IconButton } from './Button';
import { Icon } from './Icon';
import { Text } from './Text';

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
   * the press silently. Falls back to a no-op when unset, and is ignored
   * while `dismissible` is true.
   */
  onBlockedBack?: () => void;
  /**
   * Fired by the Modal after dismissal completes (the slide-out has
   * finished and the underlying screen is presented again). The moment to
   * return accessibility focus to the row that invoked the sheet — doing
   * it from the close handler races the still-presented dialog window.
   */
  onDismiss?: () => void;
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
   * the form→reveal swap; the remount resets body scroll by design.
   */
  secure?: boolean;
}

const noop = () => {};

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
  dismissible = true,
  title,
  subtitle,
  children,
  testID,
  resetKey,
  secure = false,
}: SheetProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const insets = useSafeAreaInsets();
  // Bumped once capture protection engages so the Modal remounts and its
  // Android dialog is recreated sampling `FLAG_SECURE` (module note).
  const [secureEpoch, setSecureEpoch] = useState(0);

  useEffect(() => {
    if (!secure || !visible) return;
    let cancelled = false;
    void (async () => {
      try {
        await ScreenCapture.preventScreenCaptureAsync();
      } catch {
        // Protection unavailable: still remount (harmless) and let the
        // caller's own blocked/unblocked copy carry the disclosure.
      }
      if (cancelled) return;
      setSecureEpoch((epoch) => epoch + 1);
      await ScreenCapture.enableAppSwitcherProtectionAsync().catch(() => {});
    })();
    return () => {
      cancelled = true;
      void ScreenCapture.disableAppSwitcherProtectionAsync().catch(() => {});
      void ScreenCapture.allowScreenCaptureAsync().catch(() => {});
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
  // the Modal lands it. Web's focus trap owns its landing.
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
    }
  };

  const handleBack = !dismissible ? (onBlockedBack ?? noop) : (onBackRequest ?? onRequestClose);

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
      onShow={focusTitle}
      onDismiss={onDismiss}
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
                paddingHorizontal: theme.spacing.lg,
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
              <IconButton label="Close" onPress={onRequestClose} disabled={!dismissible}>
                <Icon name="close" size={18} />
              </IconButton>
            </View>
            <ScrollView
              key={resetKey}
              style={styles.body}
              contentContainerStyle={{ paddingBottom: theme.spacing.xs }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/* Inner measure wrapper: the panel cap bounds the header, this
                  bounds the body at the same 640 pt (`Screen` parity) without
                  relying on content-container `alignSelf`/`maxWidth`. */}
              <View style={[styles.bodyInner, { gap: theme.spacing.lg }]}>{children}</View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
        {/* Scrim LAST in the tree (module note): RNW's ModalFocusTrap lands
            on the first programmatically-focusable descendant, so the panel
            (zIndex above) must precede the scrim in DOM order. Paint order
            is unaffected — the host's zIndex keeps the panel on top. */}
        <Pressable
          testID={testID ? `${testID}-scrim` : undefined}
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={dismissible ? onRequestClose : undefined}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          focusable={false}
          disabled={!dismissible}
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
  header: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  title: { flex: 1 },
  // Grows to its content and shrinks under the 92 % cap, which is what makes
  // a short confirm sheet short and a long form scrollable.
  body: { flexGrow: 0, flexShrink: 1 },
  bodyInner: { maxWidth: 640, width: '100%', alignSelf: 'center' },
});
