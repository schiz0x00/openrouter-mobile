/**
 * The one switch row: whole-row Pressable (minHeight 44), a single
 * screen-reader stop (`role="switch"`, checked state, label+detail merged
 * into one announcement; visible texts hidden from AT), and a shared custom
 * animated switch whose thumb colour is state-aware — no single `thumbColor`
 * clears contrast on both tracks. `haptics.selection()` fires here, only
 * when the toggle actually flips.
 */

import React, { useContext, useEffect, useRef } from 'react';
import { I18nManager, Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { GroupedDensityContext } from './GroupedList';
import { SurfaceLevelContext } from './Surface';
import { Text } from './Text';

export type ToggleTone = 'accent' | 'danger';

export interface ToggleRowProps {
  label: string;
  detail?: string;
  /** Announcement override; defaults to `[label, detail].join(', ')`. Use
   * when the visible label needs spoken context the row does not show. */
  accessibilityLabel?: string;
  value: boolean;
  onToggle: (next: boolean) => void;
  tone?: ToggleTone;
  disabled?: boolean;
  /** Drops horizontal padding for rows inside a padded surface (mirrors
   * `ListRow`'s inset mode; the settings visibility row uses it). */
  inset?: boolean;
  testID?: string;
  /** Ref to the root Pressable — for callers that must move focus onto the
   * switch after an inline recovery unmounts the previously focused control. */
  ref?: React.Ref<View>;
}

// Track/thumb geometry: 46×28 track, 22 thumb, 2pt track padding.
const TRACK_WIDTH = 46;
const TRACK_HEIGHT = 28;
const THUMB_SIZE = 22;
const TRACK_PADDING = 2;

export function ToggleRow({
  label,
  detail,
  accessibilityLabel,
  value,
  onToggle,
  tone = 'accent',
  disabled = false,
  inset = false,
  testID,
  ref,
}: ToggleRowProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const surfaceLevel = useContext(SurfaceLevelContext);
  const groupDensity = useContext(GroupedDensityContext);
  // Pressed fill: `surfacePressed` is ~invisible on sunken/grouped grounds
  // in light, and washed out on elevated grounds in dark — those take the
  // further-stepped fills below.
  const pressedFill =
    surfaceLevel === 'elevated'
      ? theme.name === 'dark'
        ? theme.colors.borderStrong
        : theme.colors.surfacePressedSunken
      : inset || surfaceLevel === 'sunken' || groupDensity !== null
        ? theme.colors.surfacePressedSunken
        : theme.colors.surfacePressed;
  const progress = useSharedValue(value ? 1 : 0);
  // Seeded at the current value, so animating to the same target on mount is
  // a no-op: settle directly unless the value actually flipped. Motion
  // tokens are read through a ref so `theme` stays out of the deps.
  const prevValueRef = useRef<boolean | null>(null);
  const themeRef = useRef(theme);
  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);
  useEffect(() => {
    if (prevValueRef.current === value) return;
    const first = prevValueRef.current === null;
    prevValueRef.current = value;
    if (first || reduceMotion) {
      progress.value = value ? 1 : 0;
      return;
    }
    const activeTheme = themeRef.current;
    progress.value = withTiming(value ? 1 : 0, {
      duration: activeTheme.motion.duration.fast,
      easing: easeOut(activeTheme),
    });
  }, [value, reduceMotion, progress]);

  // Signed by direction: in RTL the "on" end is to the left, so an
  // always-positive translateX would push the thumb outside the track.
  const travelSign = I18nManager.isRTL ? -1 : 1;
  // Travel derives from the theme hairline (track − thumb − paddings − borders).
  const thumbTravel = TRACK_WIDTH - THUMB_SIZE - TRACK_PADDING * 2 - theme.hairline * 2;
  const thumbTransform = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * thumbTravel * travelSign }],
  }));

  const onTrackColor = tone === 'danger' ? theme.colors.danger : theme.colors.accent;
  // `onAccent` is the ink on accent; on the danger fill `surface` clears.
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

  const a11yLabel = accessibilityLabel ?? [label, detail].filter(Boolean).join(', ');

  return (
    <Pressable
      ref={ref}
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
      {...(Platform.OS === 'web'
        ? ({
            'aria-checked': value,
            onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
              if (e.key === ' ' && !disabled && !e.repeat) {
                e.preventDefault?.();
                void haptics.selection();
                onToggle(!value);
              }
            },
          } as Record<string, unknown>)
        : null)}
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
          backgroundColor: pressed || hovered ? pressedFill : 'transparent',
          // Inset rows sit inside a padded card, so the pressed fill clips
          // to the card's rounded corners instead of spilling square.
          ...(inset ? { borderRadius: theme.radius.md } : null),
        },
        // Web focus outline, inset (`outlineOffset: -2`) so a RowGroup card's
        // `overflow: 'hidden'` cannot clip it (ListRow precedent).
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineOffset: -2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
      <View
        style={styles.text}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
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
        {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
        style={[
          styles.track,
          {
            width: TRACK_WIDTH,
            height: TRACK_HEIGHT,
            borderRadius: TRACK_HEIGHT / 2,
            paddingHorizontal: TRACK_PADDING,
            backgroundColor: trackBackground,
            borderColor: trackBorder,
            borderWidth: theme.hairline,
          },
        ]}
      >
        <Animated.View
          style={[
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
  track: { justifyContent: 'center' },
});
