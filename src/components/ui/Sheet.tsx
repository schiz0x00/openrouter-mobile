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
 *     element with the `header` role. On web the Modal focus trap landing
 *     on the first focusable control (the X) is the accepted fallback.
 *   - `onBackRequest` is distinct from `onRequestClose`: the Modal callback
 *     (Android hardware/predictive back) routes to `onBackRequest` when one
 *     is supplied — wizard/dirty sheets step back or confirm instead of
 *     discarding — while scrim and X always mean "close" via
 *     `onRequestClose`.
 */

import React, { useRef } from 'react';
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
   * When false the scrim, the X and the Android back button stop dismissing.
   * Used while a mutation is in flight, where a dismissal would drop the only
   * copy of a raw key with the server-side object already created.
   */
  dismissible?: boolean;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  testID?: string;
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
  dismissible = true,
  title,
  subtitle,
  children,
  testID,
}: SheetProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const insets = useSafeAreaInsets();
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
  // title instead (`TYPE_ANNOUNCEMENT`) and TalkBack's initial focus is
  // wherever the Modal lands it. Web's focus trap owns its landing.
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
      AccessibilityInfo.announceForAccessibility(title);
    }
  };

  const handleBack = !dismissible ? noop : (onBackRequest ?? onRequestClose);

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reduceMotion ? 'none' : 'slide'}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={handleBack}
      onShow={focusTitle}
      testID={testID}
    >
      <View style={styles.root}>
        <Pressable
          testID={testID ? `${testID}-scrim` : undefined}
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={dismissible ? onRequestClose : undefined}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          focusable={false}
          disabled={!dismissible}
        />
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
              style={styles.body}
              contentContainerStyle={{ gap: theme.spacing.lg, paddingBottom: theme.spacing.xs }}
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

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  host: { maxHeight: '92%' },
  sheet: { borderBottomWidth: 0, flexShrink: 1 },
  header: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  title: { flex: 1 },
  // Grows to its content and shrinks under the 92 % cap, which is what makes
  // a short confirm sheet short and a long form scrollable.
  body: { flexGrow: 0, flexShrink: 1 },
});
