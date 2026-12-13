/**
 * The one switch row.
 *
 * The app had three toggle implementations with different sizes, thumb
 * colours and haptic behaviour (BYOK's hand-rolled switch, RN Switch rows in
 * guardrails/settings whose near-black thumb vanished on the off track, and
 * the danger-track variant on key detail). This is the shared replacement:
 *
 *   - Whole-row Pressable, `minHeight` 44 — the entire row is the target,
 *     not just the ~31pt native switch.
 *   - One screen-reader stop: role `switch` with `accessibilityState.checked`
 *     and the label + detail merged into a single announcement. The visible
 *     texts are hidden from AT so the sentence is not read three times.
 *   - A shared custom animated switch (BYOK's proven 46×28 geometry) instead
 *     of RN Switch: no single `thumbColor` clears contrast on both tracks in
 *     the dark theme (near-black thumb on chartreuse vs on a near-black off
 *     track), so the thumb colour is state-aware here — `onAccent` on the
 *     accent track, `textTertiary` on the sunken off track.
 *   - `haptics.selection()` fires here, inside the primitive, only when the
 *     toggle actually flips — callers never add their own.
 */

import React, { useEffect } from 'react';
import { I18nManager, Pressable, StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Text } from './Text';

export type ToggleTone = 'accent' | 'danger';

export interface ToggleRowProps {
  label: string;
  detail?: string;
  value: boolean;
  onToggle: (next: boolean) => void;
  tone?: ToggleTone;
  disabled?: boolean;
  /**
   * Drops the horizontal padding for rows that already sit inside a padded
   * surface (mirrors `ListRow`'s inset mode).
   */
  inset?: boolean;
  testID?: string;
}

// BYOK's proven geometry, kept: 46×28 track, 22 thumb, 2pt track padding.
const TRACK_WIDTH = 46;
const TRACK_HEIGHT = 28;
const THUMB_SIZE = 22;
const TRACK_PADDING = 2;
// Thumb travel: from the padded start to the padded end of the track
// (track width minus both borders, both paddings and the thumb).
const TRACK_BORDER = 0.5;
const THUMB_TRAVEL = TRACK_WIDTH - THUMB_SIZE - TRACK_PADDING * 2 - TRACK_BORDER * 2;

export function ToggleRow({
  label,
  detail,
  value,
  onToggle,
  tone = 'accent',
  disabled = false,
  inset = false,
  testID,
}: ToggleRowProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const progress = useSharedValue(value ? 1 : 0);

  useEffect(() => {
    if (reduceMotion) {
      progress.value = value ? 1 : 0;
      return;
    }
    progress.value = withTiming(value ? 1 : 0, {
      duration: theme.motion.duration.fast,
      easing: easeOut(theme),
    });
  }, [value, reduceMotion, progress, theme]);

  // Travel is signed by direction: in RTL the thumb rests at the right
  // (cross-start) and the "on" end is to its left, so an always-positive
  // translateX would push it ~19px outside the track. Mirroring the sign
  // keeps the thumb on the track in both directions.
  const travelSign = I18nManager.isRTL ? -1 : 1;
  const thumbTransform = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * THUMB_TRAVEL * travelSign }],
  }));

  const onTrackColor = tone === 'danger' ? theme.colors.danger : theme.colors.accent;
  // On-danger/on tracking thumb: `onAccent` is the ink on accent; on the
  // danger fill the surface tone clears contrast in both themes.
  const onThumbColor = tone === 'danger' ? theme.colors.surface : theme.colors.onAccent;

  const trackBackground = disabled
    ? theme.colors.surfacePressed
    : value
      ? onTrackColor
      : theme.colors.surfaceSunken;
  const trackBorder = disabled ? theme.colors.border : value ? onTrackColor : theme.colors.border;
  const thumbBackground = disabled
    ? theme.colors.textDisabled
    : value
      ? onThumbColor
      : theme.colors.textTertiary;

  const a11yLabel = [label, detail].filter(Boolean).join(', ');

  return (
    <Pressable
      testID={testID}
      disabled={disabled}
      onPress={() => {
        if (disabled) return;
        void haptics.selection();
        onToggle(!value);
      }}
      accessibilityRole="switch"
      accessibilityLabel={a11yLabel}
      accessibilityState={{ checked: value, disabled }}
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        styles.row,
        {
          minHeight: 44,
          gap: theme.spacing.md,
          paddingVertical: theme.spacing.sm,
          paddingHorizontal: inset ? 0 : theme.spacing.lg,
          backgroundColor: pressed || hovered ? theme.colors.surfacePressed : 'transparent',
        },
        // Web keyboard focus: the accent outline `Button`/`ListRow` show, so
        // the switch the keyboard lands on is visibly focused.
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
      <View
        style={styles.text}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <Text variant="body" tone={disabled ? 'disabled' : 'primary'}>
          {label}
        </Text>
        {detail ? (
          <Text variant="caption" tone={disabled ? 'disabled' : 'tertiary'}>
            {detail}
          </Text>
        ) : null}
      </View>

      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.track,
          {
            width: TRACK_WIDTH,
            height: TRACK_HEIGHT,
            borderRadius: TRACK_HEIGHT / 2,
            paddingHorizontal: TRACK_PADDING,
            backgroundColor: trackBackground,
            borderColor: trackBorder,
          },
        ]}
      >
        <Animated.View
          style={[
            styles.thumb,
            {
              width: THUMB_SIZE,
              height: THUMB_SIZE,
              borderRadius: THUMB_SIZE / 2,
              backgroundColor: thumbBackground,
            },
            thumbTransform,
          ]}
        />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  text: { flex: 1, gap: 2 },
  track: { borderWidth: TRACK_BORDER, justifyContent: 'flex-start' },
  thumb: {},
});
