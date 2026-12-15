import React, { forwardRef, useContext, useEffect } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Icon, type IconProps } from './Icon';
import { SurfaceLevelContext } from './Surface';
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
  /** Forwarded as `accessibilityState.expanded` when set; omitted otherwise. */
  expanded?: boolean;
  /** Solid danger fill for destructive confirms, unlike the outline `destructive`. */
  filledDanger?: boolean;
  /** Tabular figures for ticking labels (e.g. a Retry-After countdown). */
  labelTabular?: boolean;
  /** Full-width. The default for the single primary action on a screen. */
  block?: boolean;
  /** Leading glyph. Use an icon component, not an emoji. */
  leading?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Announced name when it must differ from the visible label (repeated rows). */
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
}

// RN's Pressable state type only declares `pressed`; web also supplies
// `hovered`/`focused` at runtime.
type ButtonPressState = PressableStateCallbackType & {
  hovered?: boolean;
  focused?: boolean;
};

/**
 * Always renders the same host tree (`Animated.View` wrapper + `Pressable`)
 * in every state. Gating only the animation — not swapping the wrapper type —
 * keeps the Pressable's node identity (web keyboard focus, native a11y focus)
 * across `disabled`/`loading`/Reduce-Motion flips. The forwarded ref reaches
 * the Pressable (see `ButtonSurface`) so `Sheet` can return focus to it.
 */
export const Button = forwardRef<View, ButtonProps>(function Button(props, ref) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const surfaceLevel = useContext(SurfaceLevelContext);
  const isDisabled = (props.disabled ?? false) || (props.loading ?? false);
  const canPressAnimate = !isDisabled && !reduceMotion;

  // Mutated directly (no React state) so the press animation starts on the
  // UI thread with no re-render in between. Handlers are defined before the
  // settle effect below because the compiler treats a shared value used in
  // an effect as frozen for everything after it.
  const pressScale = useSharedValue(1);

  const handlePressIn = () => {
    if (!canPressAnimate) return;
    pressScale.value = withTiming(theme.press.scale, {
      duration: theme.motion.duration.fast,
      easing: easeOut(theme),
    });
  };
  const handlePressOut = () => {
    pressScale.value = withTiming(1, {
      duration: theme.motion.duration.fast,
      easing: easeOut(theme),
    });
  };

  // Settle to rest the moment animation becomes unavailable (e.g. `loading`
  // flips on mid-press). Cancel first so an in-flight animation cannot write next.
  useEffect(() => {
    if (!canPressAnimate) {
      cancelAnimation(pressScale);
      pressScale.value = 1;
    }
  }, [canPressAnimate, pressScale]);
  const pressScaleStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pressScale.value }],
  }));
  return (
    <ButtonSurface
      {...props}
      hostRef={ref}
      theme={theme}
      surfaceLevel={surfaceLevel}
      pressScaleStyle={pressScaleStyle}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
    />
  );
});

// Hook-free rendering; theme and gated press handlers arrive as props. The
// wrapper is always `Animated.View` and is the box the parent lays out.
function ButtonSurface({
  label,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  expanded,
  filledDanger = false,
  labelTabular = false,
  block = false,
  leading,
  style,
  accessibilityLabel,
  accessibilityHint,
  testID,
  hostRef,
  theme,
  surfaceLevel,
  pressScaleStyle,
  onPressIn,
  onPressOut,
}: ButtonProps & {
  hostRef?: React.Ref<View>;
  theme: ReturnType<typeof useTheme>;
  surfaceLevel: React.ContextType<typeof SurfaceLevelContext>;
  pressScaleStyle: React.ComponentProps<typeof Animated.View>['style'];
  onPressIn?: () => void;
  onPressOut?: () => void;
}) {
  const isDisabled = disabled || loading;

  // On elevated ground `surfacePressed` is near-identical to the panel, so
  // secondary rests on `track` with a `borderStrong` hairline instead.
  // Disabled keeps `surfacePressed`: `textDisabled` clears 3:1 there but not
  // on the lighter elevated step, so disabled gets the border, not the fill.
  const onElevated = surfaceLevel === 'elevated';

  const palette: Record<ButtonVariant, { bg: string; fg: string; border?: string }> = {
    primary: { bg: theme.colors.accent, fg: theme.colors.onAccent },
    secondary: {
      bg: onElevated ? theme.colors.track : theme.colors.surfacePressed,
      fg: theme.colors.text,
    },
    ghost: { bg: 'transparent', fg: theme.colors.accent },
    destructive: { bg: 'transparent', fg: theme.colors.danger, border: theme.colors.danger },
  };
  const baseColors = palette[variant];

  const elevatedBorder =
    onElevated && !filledDanger && (variant === 'secondary' || isDisabled)
      ? theme.colors.borderStrong
      : undefined;

  const colors = isDisabled
    ? {
        bg: theme.colors.surfacePressed,
        fg: theme.colors.textDisabled,
        border: elevatedBorder,
      }
    : filledDanger
      ? { bg: theme.colors.danger, fg: theme.colors.surface, border: undefined }
      : { ...baseColors, border: baseColors.border ?? elevatedBorder };

  // Re-tone a default leading `Icon` (no explicit colour/tone) to this
  // button's foreground; explicit caller styling and non-Icon leading are
  // left untouched.
  const leadingGlyph = leading
    ? React.Children.map(leading, (child) => {
        if (!React.isValidElement(child) || child.type !== Icon) return child;
        const childProps = child.props as IconProps;
        if (
          childProps.color != null ||
          (childProps.tone != null && childProps.tone !== 'secondary')
        ) {
          return child;
        }
        return React.cloneElement(child as React.ReactElement<IconProps>, {
          color: colors.fg,
        });
      })
    : leading;

  const dimensions: Record<ButtonSize, { minHeight: number; px: number }> = {
    // `minHeight`, never `height`, so the box grows at large type sizes. `sm`
    // is visually 36pt but reaches a 44pt effective target via hitSlop (on
    // web, a real 44pt box — see below).
    sm: { minHeight: 36, px: theme.spacing.md },
    md: { minHeight: 44, px: theme.spacing.lg },
    lg: { minHeight: 52, px: theme.spacing.xl },
  };
  const sizeStyle = dimensions[size];
  const isWeb = Platform.OS === 'web';
  const effectiveMinHeight = isWeb ? Math.max(44, sizeStyle.minHeight) : sizeStyle.minHeight;
  const hitSlop = isWeb ? 0 : Math.max(0, Math.round((44 - sizeStyle.minHeight) / 2));

  // Press/hover wash must step beyond the resting fill: secondary rests on
  // `surfacePressed`, filledDanger on `danger`, so washing with the resting
  // colour gave zero feedback. On elevated ground the wash steps further
  // out; light ghost/destructive keep `surfacePressed` because it is the
  // only light step where `accent` still clears 4.5:1.
  const pressedFill =
    filledDanger && !isDisabled
      ? theme.colors.dangerPressed
      : variant === 'primary' && !isDisabled
        ? theme.colors.accentPressed
        : variant === 'secondary' && !isDisabled
          ? onElevated
            ? theme.name === 'dark'
              ? theme.colors.borderStrong
              : theme.colors.surfacePressedSunken
            : theme.colors.track
          : onElevated && !isDisabled && (variant === 'ghost' || variant === 'destructive')
            ? theme.name === 'dark'
              ? theme.colors.borderStrong
              : theme.colors.surfacePressed
            : theme.colors.surfacePressed;

  const pressable = (
    <Pressable
      ref={hostRef}
      testID={testID}
      hitSlop={hitSlop}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      onPress={() => {
        if (isDisabled) return;
        void (variant === 'destructive' || filledDanger ? haptics.warning() : haptics.light());
        onPress?.();
      }}
      disabled={isDisabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{
        disabled: isDisabled,
        busy: loading,
        ...(expanded !== undefined ? { expanded } : {}),
      }}
      {...(isWeb
        ? ({
            'aria-busy': loading || undefined,
            ...(expanded !== undefined ? { 'aria-expanded': expanded } : null),
          } as Record<string, unknown>)
        : null)}
      style={({ pressed, hovered, focused }: ButtonPressState) => [
        styles.base,
        {
          minHeight: effectiveMinHeight,
          paddingHorizontal: sizeStyle.px,
          borderRadius: theme.radius.md,
          backgroundColor: colors.bg,
          paddingVertical: theme.spacing.sm,
        },
        colors.border ? { borderWidth: theme.hairline, borderColor: colors.border } : null,
        hovered && !isDisabled && !pressed ? { backgroundColor: pressedFill } : null,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid',
            }
          : null,
        pressed && !isDisabled ? { backgroundColor: pressedFill } : null,
      ]}
    >
      <View style={styles.content}>
        {/* Spinner sits alongside the retained label in the leading slot so
            the button cannot collapse to spinner width while loading. The
            wrapper hides it from AT (busy is already on the Pressable). */}
        {loading ? (
          <View
            style={styles.leadingSlot}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...(isWeb ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
          >
            <ActivityIndicator size="small" color={colors.fg} />
          </View>
        ) : leading ? (
          <View style={styles.leadingSlot}>{leadingGlyph}</View>
        ) : null}
        <Text
          variant={size === 'sm' ? 'caption' : 'bodyStrong'}
          tabular={labelTabular}
          style={[styles.label, { color: colors.fg }]}
          numberOfLines={undefined}
        >
          {label}
        </Text>
      </View>
    </Pressable>
  );

  return (
    <Animated.View style={[pressScaleStyle, block ? styles.block : null, style]}>
      {pressable}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  base: {
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
  },
  block: { alignSelf: 'stretch' },
  content: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 },
  // Fixed slot shared by the leading glyph and the spinner so swapping them
  // does not resize the button. `minWidth` so a wider leading still lays out.
  leadingSlot: {
    minWidth: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Long labels wrap and grow the box rather than ellipsizing.
  label: { flexShrink: 1, minWidth: 0 },
});

export interface IconButtonProps {
  children: React.ReactNode;
  onPress?: () => void;
  /** Required: without it an icon-only control is announced as just "button". */
  label: string;
  /** Extra consequence the label cannot carry (e.g. clipboard lifetime). */
  accessibilityHint?: string;
  disabled?: boolean;
  size?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Square icon-only control at the 44pt touch minimum. Forwards its ref to
 * the host `Pressable` so a caller can return a11y focus to it after a sheet.
 */
export const IconButton = forwardRef<View, IconButtonProps>(function IconButton(
  { children, onPress, label, accessibilityHint, disabled = false, size = 44, style, testID },
  ref
) {
  const theme = useTheme();
  const surfaceLevel = useContext(SurfaceLevelContext);
  // `surfacePressed` is near-invisible on sunken/elevated ground, so step the
  // wash one token further out there.
  const pressedFill =
    surfaceLevel === 'sunken'
      ? theme.colors.surfacePressedSunken
      : surfaceLevel === 'elevated'
        ? theme.name === 'dark'
          ? theme.colors.borderStrong
          : theme.colors.surfacePressedSunken
        : theme.colors.surfacePressed;
  // Disabled glyphs re-tone to `textDisabled` rather than a container opacity dim.
  const glyphs = disabled
    ? React.Children.map(children, (child) => {
        if (React.isValidElement(child) && child.type === Icon) {
          return React.cloneElement(child, { tone: 'disabled', color: undefined } as never);
        }
        return child;
      })
    : children;
  const box = Platform.OS === 'web' ? Math.max(44, size) : size;
  return (
    <Pressable
      ref={ref}
      testID={testID}
      onPress={() => {
        void haptics.selection();
        onPress?.();
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      hitSlop={Math.max(0, Math.round((44 - box) / 2))}
      style={({ pressed, hovered, focused }: ButtonPressState) => [
        {
          width: box,
          height: box,
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: theme.radius.sm,
        },
        pressed && !disabled ? { backgroundColor: pressedFill } : null,
        hovered && !disabled && !pressed ? { backgroundColor: pressedFill } : null,
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
        style,
      ]}
    >
      {glyphs}
    </Pressable>
  );
});
