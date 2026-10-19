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
 */

import React from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { IconButton } from './Button';
import { Icon } from './Icon';
import { Text } from './Text';

export interface SheetProps {
  visible: boolean;
  onRequestClose: () => void;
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

export function Sheet({
  visible,
  onRequestClose,
  dismissible = true,
  title,
  subtitle,
  children,
  testID,
}: SheetProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const insets = useSafeAreaInsets();

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reduceMotion ? 'none' : 'slide'}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={dismissible ? onRequestClose : noop}
      testID={testID}
    >
      <View style={styles.root}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={dismissible ? onRequestClose : undefined}
          accessibilityRole="button"
          accessibilityLabel="Close"
          accessibilityState={{ disabled: !dismissible }}
          disabled={!dismissible}
        />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.host}
        >
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                borderWidth: theme.hairline,
                borderTopLeftRadius: theme.radius.xl,
                borderTopRightRadius: theme.radius.xl,
                paddingTop: theme.spacing.lg,
                paddingHorizontal: theme.spacing.lg,
                paddingBottom: Math.max(insets.bottom, theme.spacing.lg),
                gap: theme.spacing.md,
              },
            ]}
          >
            <View style={[styles.header, { gap: theme.spacing.md }]}>
              <View style={styles.title}>
                <Text variant="headline" accessibilityRole="header">
                  {title}
                </Text>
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
