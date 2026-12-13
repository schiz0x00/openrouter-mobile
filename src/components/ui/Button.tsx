import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Text } from './Text';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps {
  label: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  loading?: boolean;
  /**
   * Toggle-button selected state (e.g. the spend-cap mode choice), announced
   * in `accessibilityState.selected` and shown with the accent-tinted fill.
   * Selection must never be colour-only with no state behind it.
   */
  selected?: boolean;
  /**
   * Solid danger fill for destructive sheet confirms — stronger than the
   * neutral Cancel beside it, unlike the outline-only `destructive` variant.
   */
  filledDanger?: boolean;
  /** Full-width. The default for the single primary action on a screen. */
  block?: boolean;
  /** Leading glyph. Use an icon component, not an emoji. */
  leading?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  accessibilityHint?: string;
  testID?: string;
}

/**
 * RN's Pressable state type only declares `pressed` upstream; the web build
 * also supplies `hovered`/`focused` at runtime. Widened here, optional, so
 * the callback stays assignable while web gets hover/focus parity.
 */
type ButtonPressState = PressableStateCallbackType & {
  hovered?: boolean;
  focused?: boolean;
};

export function Button({
  label,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  selected = false,
  filledDanger = false,
  block = false,
  leading,
  style,
  accessibilityHint,
  testID,
}: ButtonProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const isDisabled = disabled || loading;

  const palette: Record<ButtonVariant, { bg: string; fg: string; border?: string }> = {
    primary: { bg: theme.colors.accent, fg: theme.colors.onAccent },
    secondary: { bg: theme.colors.surfacePressed, fg: theme.colors.text },
    ghost: { bg: 'transparent', fg: theme.colors.accent },
    destructive: { bg: 'transparent', fg: theme.colors.danger, border: theme.colors.danger },
  };
  const baseColors = palette[variant];

  // Disabled must never read as the accent at 45% opacity (the old paint):
  // it renders exactly like a disabled secondary — sunken fill, disabled ink.
  // `filledDanger` inverts `surface` under the danger fill, which clears
  // contrast in both themes (#fff on light danger, near-black on dark danger).
  const colors = isDisabled
    ? { bg: theme.colors.surfacePressed, fg: theme.colors.textDisabled, border: undefined }
    : filledDanger
      ? { bg: theme.colors.danger, fg: theme.colors.surface, border: undefined }
      : selected
        ? { bg: theme.colors.accentSubtle, fg: theme.colors.accent, border: theme.colors.accent }
        : baseColors;

  const dimensions: Record<ButtonSize, { minHeight: number; px: number }> = {
    // md and lg meet the 44pt touch minimum outright. sm renders at 36pt for
    // inline and secondary actions beside body text, and is brought up to a
    // 44pt *effective* target by the `hitSlop` below — the same trick
    // `IconButton` uses. The visual box stays 36pt because the four sm call
    // sites (connect footer, key detail, keys sheet, GatedState) depend on the
    // compact inline rhythm, and 44pt would visibly break it.
    //
    // `minHeight`, never `height`: at large Dynamic Type sizes the label must
    // grow the box instead of clipping inside a fixed 36/44/52pt frame.
    sm: { minHeight: 36, px: theme.spacing.md },
    md: { minHeight: 44, px: theme.spacing.lg },
    lg: { minHeight: 52, px: theme.spacing.xl },
  };
  const sizeStyle = dimensions[size];
  const hitSlop = Math.max(0, Math.round((44 - sizeStyle.minHeight) / 2));

  const pressedFill =
    filledDanger && !isDisabled
      ? theme.colors.danger
      : variant === 'primary' && !isDisabled && !selected
        ? theme.colors.accentPressed
        : theme.colors.surfacePressed;

  return (
    <Pressable
      testID={testID}
      hitSlop={hitSlop}
      onPress={() => {
        if (isDisabled) return;
        void (variant === 'destructive' || filledDanger ? haptics.warning() : haptics.light());
        onPress?.();
      }}
      disabled={isDisabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: isDisabled, busy: loading, selected }}
      style={({ pressed, hovered, focused }: ButtonPressState) => [
        styles.base,
        {
          minHeight: sizeStyle.minHeight,
          paddingHorizontal: sizeStyle.px,
          borderRadius: theme.radius.md,
          backgroundColor: colors.bg,
          // Vertical padding lets a wrapped label at 2.0x type grow the box
          // rhythmically instead of touching its edges.
          paddingVertical: theme.spacing.sm,
        },
        colors.border ? { borderWidth: theme.hairline, borderColor: colors.border } : null,
        block ? styles.block : null,
        // Web parity: hover reads the same wash as press; focus gets a real
        // accent outline (outline does not consume layout, unlike a border).
        hovered && !isDisabled && !pressed ? { backgroundColor: pressedFill } : null,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid',
            }
          : null,
        // The one press-feedback system: the shared `press.scale` token,
        // gated by Reduce Motion, over a fill wash. No opacity dimming —
        // that washed fills below their tested contrast instead of
        // communicating press.
        pressed && !isDisabled
          ? {
              backgroundColor: pressedFill,
              transform: [{ scale: reduceMotion ? 1 : theme.press.scale }],
            }
          : null,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={colors.fg} />
      ) : (
        <View style={styles.content}>
          {leading}
          <Text
            variant={size === 'sm' ? 'caption' : 'bodyStrong'}
            style={[styles.label, { color: colors.fg }]}
            numberOfLines={undefined}
          >
            {label}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
  },
  block: { alignSelf: 'stretch' },
  content: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 },
  // A long label ("Delete permanently" in a half-width sheet row) wraps and
  // grows the minHeight box rather than ellipsizing — a 320pt phone has
  // about 138pt for each half of a two-button row, and `bodyStrong` needs
  // more than that for the longest labels in the app. Truncation at any size
  // hides the action's meaning; wrapping does not.
  label: { flexShrink: 1, minWidth: 0 },
});

/**
 * A square icon-only control. Sized to the 44pt touch minimum regardless of
 * the glyph, and given an explicit accessibility label — an icon-only button
 * is otherwise announced as just "button".
 */
export function IconButton({
  children,
  onPress,
  label,
  disabled = false,
  size = 44,
  style,
  testID,
}: {
  children: React.ReactNode;
  onPress?: () => void;
  /** Required: without it an icon-only control is announced as just "button". */
  label: string;
  disabled?: boolean;
  size?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const theme = useTheme();
  return (
    <Pressable
      testID={testID}
      onPress={() => {
        void haptics.selection();
        onPress?.();
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      hitSlop={Math.max(0, Math.round((44 - size) / 2))}
      style={({ pressed, hovered }: ButtonPressState) => [
        {
          width: size,
          height: size,
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: theme.radius.sm,
          opacity: disabled ? 0.4 : 1,
        },
        pressed && !disabled ? { backgroundColor: theme.colors.surfacePressed } : null,
        hovered && !disabled && !pressed ? { backgroundColor: theme.colors.surfacePressed } : null,
        style,
      ]}
    >
      {children}
    </Pressable>
  );
}
