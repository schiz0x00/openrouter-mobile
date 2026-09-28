import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { haptics, useTheme } from '../../theme/ThemeProvider';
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
  /** Full-width. The default for the single primary action on a screen. */
  block?: boolean;
  /** Leading glyph. Use an icon component, not an emoji. */
  leading?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  accessibilityHint?: string;
  testID?: string;
}

export function Button({
  label,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  block = false,
  leading,
  style,
  accessibilityHint,
  testID,
}: ButtonProps) {
  const theme = useTheme();
  const isDisabled = disabled || loading;

  const palette: Record<ButtonVariant, { bg: string; fg: string; border?: string }> = {
    primary: { bg: theme.colors.accent, fg: theme.colors.onAccent },
    secondary: { bg: theme.colors.surfacePressed, fg: theme.colors.text },
    ghost: { bg: 'transparent', fg: theme.colors.accent },
    destructive: { bg: 'transparent', fg: theme.colors.danger, border: theme.colors.danger },
  };
  const colors = palette[variant];

  const dimensions: Record<ButtonSize, { height: number; px: number }> = {
    // md and lg meet the 44pt touch minimum outright. sm renders at 36pt for
    // inline and secondary actions beside body text, and is brought up to a
    // 44pt *effective* target by the `hitSlop` below — the same trick
    // `IconButton` uses. The visual box stays 36pt because the four sm call
    // sites (connect footer, key detail, keys sheet, GatedState) depend on the
    // compact inline rhythm, and 44pt would visibly break it.
    sm: { height: 36, px: theme.spacing.md },
    md: { height: 44, px: theme.spacing.lg },
    lg: { height: 52, px: theme.spacing.xl },
  };
  const sizeStyle = dimensions[size];
  const hitSlop = Math.max(0, Math.round((44 - sizeStyle.height) / 2));

  return (
    <Pressable
      testID={testID}
      hitSlop={hitSlop}
      onPress={() => {
        if (isDisabled) return;
        void (variant === 'destructive' ? haptics.warning() : haptics.light());
        onPress?.();
      }}
      disabled={isDisabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      style={({ pressed }) => [
        styles.base,
        {
          height: sizeStyle.height,
          paddingHorizontal: sizeStyle.px,
          borderRadius: theme.radius.md,
          backgroundColor: colors.bg,
          opacity: isDisabled ? 0.45 : 1,
        },
        colors.border ? { borderWidth: theme.hairline, borderColor: colors.border } : null,
        block ? styles.block : null,
        pressed && !isDisabled ? { opacity: 0.72, transform: [{ scale: 0.985 }] } : null,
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
            numberOfLines={1}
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
  // A long label ("Delete permanently" in a half-width sheet row) must
  // ellipsize inside its button rather than push past it — a 320pt phone has
  // about 138pt for each half of a two-button row, and `bodyStrong` needs
  // more than that for the longest labels in the app.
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
      style={({ pressed }) => [
        {
          width: size,
          height: size,
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: theme.radius.sm,
          opacity: disabled ? 0.4 : 1,
        },
        pressed && !disabled ? { backgroundColor: theme.colors.surfacePressed } : null,
        style,
      ]}
    >
      {children}
    </Pressable>
  );
}
