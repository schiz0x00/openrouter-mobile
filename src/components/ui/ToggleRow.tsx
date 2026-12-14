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
 *     and the label + detail merged into a single announcement (or a
 *     caller-supplied `accessibilityLabel`, for rows whose visible label alone
 *     does not say what the switch controls). The visible texts are hidden
 *     from AT so the sentence is not read three times.
 *   - A shared custom animated switch (BYOK's proven 46×28 geometry) instead
 *     of RN Switch: no single `thumbColor` clears contrast on both tracks in
 *     the dark theme (near-black thumb on chartreuse vs on a near-black off
 *     track), so the thumb colour is state-aware here — `onAccent` on the
 *     accent track, `textTertiary` on the sunken off track.
 *   - `haptics.selection()` fires here, inside the primitive, only when the
 *     toggle actually flips — callers never add their own.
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
  /**
   * Announcement override for the switch. Defaults to `label` and `detail`
   * merged (`[label, detail].join(', ')`). Pass this when the visible label
   * needs spoken context the row does not show — e.g. guardrails' per-provider
   * ZDR switches, whose visible labels are bare provider names under one
   * shared heading — without repeating that context as a visible caption on
   * every row.
   */
  accessibilityLabel?: string;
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
  /**
   * Ref to the root Pressable (React 19 ref-as-prop), for callers that must
   * move focus onto the switch after an inline recovery unmounts the control
   * that had it — e.g. settings' visibility retry, whose successful read
   * unmounts the pressed Try-again button and would otherwise drop
   * screen-reader focus to the top of the screen (mirrors `Sheet`'s
   * return-focus landing).
   */
  ref?: React.Ref<View>;
}

// BYOK's proven geometry, kept: 46×28 track, 22 thumb, 2pt track padding.
const TRACK_WIDTH = 46;
const TRACK_HEIGHT = 28;
const THUMB_SIZE = 22;
const TRACK_PADDING = 2;
// Thumb travel is derived at render from the theme hairline (see below):
// from the padded start to the padded end of the track (track width minus
// both borders, both paddings and the thumb).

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
  // Pressed/hovered fill (ListRow precedent in `Controls.tsx`): on an
  // inset row, inside a RowGroup, or on a sunken surface the ground is
  // `surface`/`surfaceSunken`, where `surfacePressed` is ~1.1:1 in light
  // (#EFEFF2 on white) — the press would be invisible. Those grounds take
  // the further-stepped `surfacePressedSunken`, the documented token for
  // exactly this hole. `groupDensity !== null` is how a RowGroup row with
  // no `inset` prop (key detail) gets the stronger fill.
  const surfaceLevel = useContext(SurfaceLevelContext);
  const groupDensity = useContext(GroupedDensityContext);
  // Elevated grounds (sheets/menus, `surfaceElevated`) wash `surfacePressed`
  // out almost entirely in dark (~1.02:1), so an elevated row takes the
  // further-stepped fill: `borderStrong` in dark, `surfacePressedSunken` in
  // light (where `borderStrong` is the elevated surface's own outline tone
  // and would read as a border, not a press).
  const pressedFill =
    surfaceLevel === 'elevated'
      ? theme.name === 'dark'
        ? theme.colors.borderStrong
        : theme.colors.surfacePressedSunken
      : inset || surfaceLevel === 'sunken' || groupDensity !== null
        ? theme.colors.surfacePressedSunken
        : theme.colors.surfacePressed;
  const progress = useSharedValue(value ? 1 : 0);
  // Seeded at the current value above, so scheduling `withTiming` to that
  // same target on mount/recycle/theme-flip is a full-duration no-op per
  // instance. Track the last target instead: the first run and any
  // unchanged-target run settle directly and never schedule an animation;
  // only an actual flip animates. Motion tokens are read through a ref so
  // `theme` stays out of the deps — a theme flip repaints every switch in
  // the tree and must not re-run this effect app-wide.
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

  // Travel is signed by direction: in RTL the thumb rests at the right
  // (cross-start) and the "on" end is to its left, so an always-positive
  // translateX would push it ~19px outside the track. Mirroring the sign
  // keeps the thumb on the track in both directions.
  const travelSign = I18nManager.isRTL ? -1 : 1;
  // The track border is the single-sourced hairline token (one physical
  // pixel at the device density), not a fixed 0.5dp literal — so thumb
  // travel derives from it here rather than from a module constant.
  const thumbTravel = TRACK_WIDTH - THUMB_SIZE - TRACK_PADDING * 2 - theme.hairline * 2;
  const thumbTransform = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * thumbTravel * travelSign }],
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
          // to the card's rounded corners instead of spilling square
          // (mirrors `ListRow` inset).
          ...(inset ? { borderRadius: theme.radius.md } : null),
        },
        // Web keyboard focus: the accent outline `Button`/`ListRow` show, so
        // the switch the keyboard lands on is visibly focused. The outline
        // is inset (`outlineOffset: -2`, the `ListRow` precedent in
        // `Controls.tsx`): this row renders inside `RowGroup` cards whose
        // inner surface is `overflow: 'hidden'` (`GroupedList.tsx`), so an
        // outside outline is clipped at the card bounds — the side bars
        // vanish entirely (the row spans the full card width) and the
        // first/last rows lose their outer bar, leaving a degraded
        // two-bars ring. Inset, the ring stays whole inside the row box.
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
  track: { justifyContent: 'center' },
  thumb: {},
});
