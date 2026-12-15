/**
 * Bottom sheet on the platform Modal (inherits focus, Escape and back
 * behaviour). One primitive for every sheet: panel capped at 92% of the
 * window height and 640pt wide, shrinks to fit, body scrolls internally,
 * bottom padding includes the home-indicator inset, and `footer` actions
 * pin below the scroll body.
 *
 * Accessibility: the scrim is AT-hidden (the labelled X is the one close
 * stop), the panel is modal, and on open iOS focuses the header group
 * while Android/web announce title+subtitle. Back routes to
 * `onBackRequest` (or the blocked handler), scrim/X to `onRequestClose`.
 * Dismiss completion (returnFocus, then `onDismiss`) runs exactly once
 * per showing: via Modal `onDismiss` on iOS/web, synthesized from the
 * `visible` edge on Android, where RN never dispatches it.
 *
 * Secure sheets: Android samples `FLAG_SECURE` only when the dialog is
 * created, so engaging capture protection remounts the Modal (epoch
 * key). Until engaged the body renders nothing — no plaintext frame
 * in the old dialog; the remount restores scroll (keyed to `resetKey`)
 * and does not re-fire the header move. The epoch resets when dismissal
 * completes so the next presentation slides again.
 *
 * Web: the scrim renders after the panel so the Modal focus trap lands
 * on the panel's Close button, never the scrim.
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
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { acquireScreenCaptureProtection } from '../../lib/screenCapture';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Spacing } from '../../theme/tokens';
import { IconButton } from './Button';
import { RowClose } from './Icon';
import { announce } from './States';
import { SurfaceLevelContext } from './Surface';
import { Text } from './Text';

/**
 * Panel horizontal padding — single source of truth. The keys screen
 * subtracts this token (x2) from the sheet width to size revealed-key
 * lines, so it must not drift from a duplicated constant there.
 */
export const SHEET_PANEL_PADDING_X = Spacing.lg;

export interface SheetProps {
  visible: boolean;
  onRequestClose: () => void;
  /** Back (Modal `onRequestClose`) handler; scrim/X use `onRequestClose`. Defaults to it. */
  onBackRequest?: () => void;
  /**
   * Called instead of dismissing while `dismissible` is false (dismissal
   * stays blocked). Default: throttled generic announcement.
   */
  onBlockedBack?: () => void;
  /** Fired once after dismissal completes, after `returnFocus` has run. */
  onDismiss?: () => void;
  /** Invoker ref (+ its label) that accessibility focus returns to on dismiss. */
  returnFocus?: { ref: RefObject<unknown>; label?: string };
  /** False while a mutation is in flight: scrim/X/back announce, never dismiss. */
  dismissible?: boolean;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  /** Actions pinned below (outside) the scrolling body. */
  footer?: React.ReactNode;
  /** Defaults to false. */
  showsVerticalScrollIndicator?: boolean;
  testID?: string;
  /** Remounts the body ScrollView (scroll reset) when this changes. */
  resetKey?: string | number;
  /**
   * A raw secret is about to be revealed: engage capture protection and
   * remount the Modal so the Android dialog is created `FLAG_SECURE`.
   * Body renders nothing until engagement lands.
   */
  secure?: boolean;
}

// One wording for the blocked state: announcement and Close hint.
const BLOCKED_BACK_MESSAGE = 'Still finishing — wait for it to complete';
const BLOCKED_BACK_ANNOUNCE_THROTTLE_MS = 2_000;
// Android slide-out settle before the synthesized dismiss completion;
// presentations already at animationType 'none' complete at 0ms.
const SHEET_SLIDE_DISMISS_SETTLE_MS = 300;

/** iOS focus move; findNodeHandle may have no tag in tests, so fall back to the instance. */
function focusNode(target: unknown): void {
  if (target == null) return;
  const node = findNodeHandle(target as never) ?? target;
  AccessibilityInfo.setAccessibilityFocus(node as never);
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
  footer,
  showsVerticalScrollIndicator = false,
  testID,
  resetKey,
  secure = false,
}: SheetProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const insets = useSafeAreaInsets();
  // Bumped when capture protection engages so the Modal remounts into a
  // FLAG_SECURE dialog. Reset on dismiss completion (not the `visible`
  // flip, which would kill the slide-out) so later presentations slide.
  const [secureEpoch, setSecureEpoch] = useState(0);
  // True only between engagement landing and the next secure/visible
  // drop. While `secure` is set and this is false, nothing renders.
  const [secureEngaged, setSecureEngaged] = useState(false);
  // Adjust-during-render: disengage in the same commit `secure`/`visible`
  // drops, or a re-show renders revealed children into a fresh dialog.
  const [prevSecureVisible, setPrevSecureVisible] = useState({ secure, visible });
  if (prevSecureVisible.secure !== secure || prevSecureVisible.visible !== visible) {
    setPrevSecureVisible({ secure, visible });
    if (!secure || !visible) setSecureEngaged(false);
  }

  useEffect(() => {
    if (!secure || !visible) return;
    let cancelled = false;
    let release: (() => void) | null = null;
    void (async () => {
      try {
        release = await acquireScreenCaptureProtection();
      } catch {
        // Failed engage still remounts (harmless) and reveals.
        release = null;
      }
      if (cancelled) {
        // Cleanup landed mid-engage: hand the hold straight back.
        release?.();
        return;
      }
      // One commit: remount into a dialog created after the flag is set,
      // and lift the render gate.
      setSecureEpoch((epoch) => epoch + 1);
      setSecureEngaged(true);
    })();
    return () => {
      cancelled = true;
      // Release only this hold; the ref-counted guard tears the flags
      // down when the last stacked hold goes.
      release?.();
    };
  }, [secure, visible]);

  // A real accessibility element (`header` role) for iOS focus to land on.
  const headerRef = useRef<View>(null);

  // On presentation (onShow, not the `visible` flip): iOS focuses the
  // header group; Android/web announce title+subtitle (the iOS focus
  // call is a stub on Android, and the web trap lands on Close).
  const focusTitle = () => {
    if (Platform.OS === 'ios') {
      focusNode(headerRef.current);
    } else if (Platform.OS === 'android') {
      AccessibilityInfo.announceForAccessibility(subtitle ? `${title}. ${subtitle}` : title);
    } else if (Platform.OS === 'web') {
      announce(subtitle ? `${title}. ${subtitle}` : title);
    }
  };

  // The secure remount presents a second onShow for the same showing;
  // fire the header move only for the first presentation.
  const headerFocusedRef = useRef(false);
  useEffect(() => {
    if (!visible) headerFocusedRef.current = false;
  }, [visible]);

  const handleShow = () => {
    if (headerFocusedRef.current) return;
    headerFocusedRef.current = true;
    focusTitle();
  };

  // Latest dismissal inputs, refreshed every commit: the Android
  // completion runs ~one slide-out after the flip, when a caller may
  // have refreshed the invoker label or handler.
  const returnFocusRef = useRef(returnFocus);
  const onDismissRef = useRef(onDismiss);
  const resetKeyRef = useRef(resetKey);
  useEffect(() => {
    returnFocusRef.current = returnFocus;
    onDismissRef.current = onDismiss;
    resetKeyRef.current = resetKey;
  });

  const restoreReturnFocus = () => {
    const target = returnFocusRef.current?.ref.current;
    if (target == null) return;
    if (Platform.OS === 'ios') {
      focusNode(target);
    } else {
      if (returnFocusRef.current?.label) announce(returnFocusRef.current.label);
      if (Platform.OS === 'web') {
        try {
          const node = findNodeHandle(target as never) as unknown as {
            focus?: () => void;
          } | null;
          node?.focus?.();
        } catch {
          // DOM focus is best-effort; the announcement already ran.
        }
      }
    }
  };

  // Track the resting offset so the secure remount can restore scroll,
  // stamped with resetKey so a resetKey change (explicit start-at-top)
  // discards it. Secure sheets stream onScroll (16ms); others record
  // drag/momentum end only, avoiding ~60 JS scroll events/sec.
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
      const y = bodyScrollKeyRef.current === resetKey ? bodyScrollOffsetRef.current : 0;
      bodyScrollRef.current?.scrollTo({ y, animated: false });
    }
  }, [secureEpoch, visible, resetKey]);

  // Dismissal completion: epoch/scroll reset, returnFocus, onDismiss.
  // Idempotent per showing, driven by Modal onDismiss (iOS/web) or the
  // Android synthesis below.
  const hasShownRef = useRef(visible);
  const dismissConsumedRef = useRef(false);
  const epochResetPendingRef = useRef(false);
  const pendingDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const performDismiss = () => {
    if (!hasShownRef.current || dismissConsumedRef.current) return;
    dismissConsumedRef.current = true;
    hasShownRef.current = false;
    epochResetPendingRef.current = false;
    if (pendingDismissTimerRef.current != null) {
      clearTimeout(pendingDismissTimerRef.current);
      pendingDismissTimerRef.current = null;
    }
    setSecureEpoch(0);
    setSecureEngaged(false);
    headerFocusedRef.current = false;
    bodyScrollOffsetRef.current = 0;
    bodyScrollKeyRef.current = resetKeyRef.current;
    restoreReturnFocus();
    onDismissRef.current?.();
  };
  const performDismissRef = useRef(performDismiss);
  useEffect(() => {
    performDismissRef.current = performDismiss;
  });

  // Cancel a pending Android completion on unmount.
  useEffect(
    () => () => {
      if (pendingDismissTimerRef.current != null) {
        clearTimeout(pendingDismissTimerRef.current);
        pendingDismissTimerRef.current = null;
      }
    },
    []
  );

  // Android never dispatches Modal onDismiss, so synthesize completion
  // from the visible edge after the slide settles (0ms at 'none'). A
  // re-show cancels it; the deferred epoch reset applies at that show.
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (visible) {
      hasShownRef.current = true;
      if (wasVisible) return;
      dismissConsumedRef.current = false;
      if (pendingDismissTimerRef.current != null) {
        clearTimeout(pendingDismissTimerRef.current);
        pendingDismissTimerRef.current = null;
      }
      if (epochResetPendingRef.current) {
        epochResetPendingRef.current = false;
        setSecureEpoch(0);
      }
      return;
    }
    if (!wasVisible) return;
    if (!hasShownRef.current || dismissConsumedRef.current) return;
    if (Platform.OS !== 'android') return;
    const effectiveAnimationType = reduceMotion || secureEpoch > 0 ? 'none' : 'slide';
    epochResetPendingRef.current = true;
    pendingDismissTimerRef.current = setTimeout(
      () => {
        pendingDismissTimerRef.current = null;
        performDismissRef.current();
      },
      effectiveAnimationType === 'slide' ? SHEET_SLIDE_DISMISS_SETTLE_MS : 0
    );
  }, [visible, secureEpoch, reduceMotion]);

  // Blocked dismissal: announce (throttled) when no caller handler, so
  // back/Escape/Close never reads as a hang.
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
      // Epoch key recreates the Android dialog after FLAG_SECURE is set.
      key={secureEpoch}
      visible={visible}
      transparent
      // A secure remount swaps content in place — no second slide-up.
      animationType={reduceMotion || secureEpoch > 0 ? 'none' : 'slide'}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={handleBack}
      onShow={handleShow}
      // Real dismissal event on iOS/web; synthesized on Android above.
      onDismiss={performDismiss}
      testID={testID}
    >
      <View style={styles.root}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.host}
        >
          {/* Panel paints `surfaceElevated`, so contents read the elevated
              level. Scoped to the panel; scrim/host stay outside. */}
          <SurfaceLevelContext.Provider value="elevated">
            <View
              accessibilityViewIsModal
              // Web-only modal trait; absent (not false) on native.
              {...(Platform.OS === 'web' ? { accessibilityModal: true } : null)}
              style={[
                styles.sheet,
                {
                  backgroundColor: theme.colors.surfaceElevated,
                  // borderElevated, not border: the plain border is nearly
                  // invisible on the elevated fill in dark.
                  borderColor: theme.colors.borderElevated,
                  borderWidth: theme.hairline,
                  borderTopLeftRadius: theme.radius.xl,
                  borderTopRightRadius: theme.radius.xl,
                  paddingTop: theme.spacing.lg,
                  paddingHorizontal: SHEET_PANEL_PADDING_X,
                  paddingBottom: Math.max(insets.bottom, theme.spacing.lg),
                  gap: theme.spacing.md,
                },
                theme.elevation.sheet,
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
                {/* While !dismissible the X stays enabled-but-intercepted:
                    a disabled button's press is silent. Static RowClose
                    glyph (a font glyph pops in late inside a Modal). */}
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
                // onScroll stream only for secure sheets (see tracking note).
                onScroll={secure ? handleBodyScroll : undefined}
                onScrollEndDrag={handleBodyScroll}
                onMomentumScrollEnd={handleBodyScroll}
                scrollEventThrottle={secure ? 16 : undefined}
                style={styles.body}
                contentContainerStyle={{ paddingBottom: theme.spacing.xs }}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={showsVerticalScrollIndicator}
              >
                {/* Inner 640pt measure cap, matching the panel cap. */}
                <View style={[styles.bodyInner, { gap: theme.spacing.lg }]}>
                  {/* No revealed children until protection + remount land. */}
                  {secure && !secureEngaged ? null : children}
                </View>
              </ScrollView>
              {footer != null && !(secure && !secureEngaged) ? (
                <View style={{ gap: theme.spacing.lg }}>{footer}</View>
              ) : null}
            </View>
          </SurfaceLevelContext.Provider>
        </KeyboardAvoidingView>
        {/* Scrim last so the web focus trap lands on Close (panel zIndex
            paints above it). Blocked taps route to the blocked handler. */}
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
  // Centres the panel; zIndex paints it above the later-rendered scrim.
  host: { maxHeight: '92%', width: '100%', alignItems: 'center', zIndex: 1 },
  sheet: { borderBottomWidth: 0, flexShrink: 1, width: '100%', maxWidth: 640, alignSelf: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { flex: 1 },
  // Grows to content, shrinks under the 92% cap so long forms scroll.
  body: { flexGrow: 0, flexShrink: 1 },
  bodyInner: { maxWidth: 640, width: '100%', alignSelf: 'center' },
});
