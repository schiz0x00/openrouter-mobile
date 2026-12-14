import React, { forwardRef } from 'react';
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
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Icon, type IconProps } from './Icon';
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
   * Disclosure state (e.g. a "Show what this governs" toggle): forwarded as
   * `accessibilityState.expanded` when set, so a screen reader announces the
   * expanded/collapsed fact instead of only the flipped label. Omitted
   * entirely when unset, so ordinary buttons expose no expanded state.
   */
  expanded?: boolean;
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
  /** Announced name when it must differ from the visible label (repeated rows). */
  accessibilityLabel?: string;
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

/**
 * The branch: animated only when a press can actually animate.
 *
 * Every `Button` used to allocate a Reanimated shared value, an
 * animated-style subscription and a wrapper `Animated.View` for the whole
 * session — including disabled buttons (an `ErrorState` "Try again" held
 * disabled through a minutes-long Retry-After) and *every* button of a
 * Reduce-Motion user, where the press animation is a no-op by construction.
 * With ~135 call sites retained across five tabs that was dozens of
 * permanent native wrappers. `ProgressMeter` already branches this way
 * (`Display.tsx`'s static/animated split, adopted for exactly this
 * per-instance cost); `Button` now does the same. Crossing a branch
 * (disable/enable, Reduce Motion flipping, `loading` toggling — loading
 * counts as disabled) remounts the inner button: the label, palette and
 * layout are identical, only the wrapper's press-scale machinery appears
 * or drops. `IconButton` below needs no branch — it never had one.
 *
 * Deliberately no `React.memo`: callers pass often-unstable `style`/
 * `leading` identities, so a shallow compare would rarely hit, and the
 * React Compiler already caches unchanged elements.
 */
/**
 * Branch props: the caller's props plus the forwarded host ref, threaded to
 * the Pressable in `ButtonSurface` so `Sheet`'s `returnFocus` can capture
 * the exact invoker button and land accessibility focus back on it after
 * `onDismiss` (the `ListRow` forwardRef pattern in `Controls.tsx`). Without
 * it there is no node handle for the button itself — a `testID` reaches the
 * host, but a testID is not a focus target — and Button-invoked sheets
 * (e.g. the keys create-key sheet) fell back to focusing a pinned title.
 */
type ButtonBranchProps = ButtonProps & { hostRef?: React.Ref<View> };

export const Button = forwardRef<View, ButtonProps>(function Button(props, ref) {
  const reduceMotion = useReduceMotion();
  const isDisabled = (props.disabled ?? false) || (props.loading ?? false);
  if (isDisabled || reduceMotion) return <PlainButton {...props} hostRef={ref} />;
  return <AnimatedButton {...props} hostRef={ref} />;
});

function AnimatedButton(props: ButtonBranchProps) {
  const theme = useTheme();
  // Press scale is animated on the UI thread from a shared value mutated
  // directly in `onPressIn`/`onPressOut` below — no React state in between.
  // Routing the press through `useState` + an effect forced a full Button
  // re-render (palette, styles, leading subtree) and an effect round-trip
  // before `withTiming` even started, adding JS-thread latency to the very
  // animation the shared value exists to make immediate on the low-end
  // target. The animated style lives on a wrapper `Animated.View` because a
  // plain `Pressable` never re-renders from the UI thread — the Pressable
  // keeps the pressed wash via its style function, the wrapper only scales.
  // The wrapper carries `block` and the caller's `style` (flex/alignment/
  // margin layouts such as the sheet-row `flexGrow` buttons target the
  // wrapper, which is the box the parent lays out), and the Pressable
  // stretches to fill it (`styles.base`), so layout is identical to the
  // unwrapped button. This branch mounts only while the button is enabled
  // and motion is allowed, so no settle effect is needed here: becoming
  // disabled (or Reduce Motion flipping on) unmounts it and the plain
  // branch renders at scale 1.
  const pressScale = useSharedValue(1);
  const handlePressIn = () => {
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
  const pressScaleStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pressScale.value }],
  }));
  return (
    <ButtonSurface
      {...props}
      theme={theme}
      pressScaleStyle={pressScaleStyle}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
    />
  );
}

function PlainButton(props: ButtonBranchProps) {
  const theme = useTheme();
  return <ButtonSurface {...props} theme={theme} pressScaleStyle={null} />;
}

/**
 * The shared rendering for both branches: palette, dimensions and the
 * Pressable itself. Hook-free — the theme arrives as a prop — so the plain
 * branch allocates no shared value and no animated-style subscription, and
 * wraps in a plain `View` instead of an `Animated.View`. The wrapper is
 * the box the parent lays out (`block`/`style` land on it) in both
 * branches, so layout never moves when a button crosses between them.
 */
function ButtonSurface({
  label,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  selected = false,
  expanded,
  filledDanger = false,
  block = false,
  leading,
  style,
  accessibilityLabel,
  accessibilityHint,
  testID,
  hostRef,
  theme,
  pressScaleStyle,
  onPressIn,
  onPressOut,
}: ButtonProps & {
  /** Forwarded ref for the host `Pressable` (Sheet `returnFocus` target). */
  hostRef?: React.Ref<View>;
  theme: ReturnType<typeof useTheme>;
  /** The animated wrapper's style, or `null` on the plain branch. */
  pressScaleStyle: React.ComponentProps<typeof Animated.View>['style'] | null;
  onPressIn?: () => void;
  onPressOut?: () => void;
}) {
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

  // A leading `Icon` with neither an explicit `color` nor an explicit
  // non-default `tone` inherits `Icon`'s default `tone="secondary"`
  // (textSecondary) — invisible-to-weak on a primary button's accent fill,
  // and wrong on every palette (destructive ink, filledDanger's surface
  // ink, selected's accent ink, disabled ink). Re-tone exactly those glyphs
  // to this button's resolved foreground (`colors.fg`: onAccent on an
  // enabled primary, textDisabled when disabled), mirroring `IconButton`'s
  // disabled cloning below. An explicit caller colour/tone (e.g.
  // workspaces' save-cap check, which already encodes enabled/disabled)
  // and any non-Icon leading (a `Text` glyph, a spinner slot) are left
  // untouched.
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
    // md and lg meet the 44pt touch minimum outright. sm renders at 36pt for
    // inline and secondary actions beside body text, and is brought up to a
    // 44pt *effective* target by the `hitSlop` below — the same trick
    // `IconButton` uses. The visual box stays 36pt because the four sm call
    // sites (connect footer, key detail, keys sheet, ManagementGate) depend on the
    // compact inline rhythm, and 44pt would visibly break it.
    //
    // `minHeight`, never `height`: at large Dynamic Type sizes the label must
    // grow the box instead of clipping inside a fixed 36/44/52pt frame.
    sm: { minHeight: 36, px: theme.spacing.md },
    md: { minHeight: 44, px: theme.spacing.lg },
    lg: { minHeight: 52, px: theme.spacing.xl },
  };
  const sizeStyle = dimensions[size];
  // Web gets a real 44pt box instead of the native hitSlop trick: web has no
  // reliable hitSlop expansion, so an `sm` button must actually render at
  // 44pt tall there (and needs no hitSlop once it does). Native keeps the
  // compact visual box plus hitSlop to the effective 44pt target.
  const isWeb = Platform.OS === 'web';
  const effectiveMinHeight = isWeb ? Math.max(44, sizeStyle.minHeight) : sizeStyle.minHeight;
  const hitSlop = isWeb ? 0 : Math.max(0, Math.round((44 - sizeStyle.minHeight) / 2));

  const pressedFill =
    filledDanger && !isDisabled
      ? theme.colors.danger
      : variant === 'primary' && !isDisabled && !selected
        ? theme.colors.accentPressed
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
        selected,
        ...(expanded !== undefined ? { expanded } : {}),
      }}
      {...(Platform.OS === 'web'
        ? ({
            'aria-busy': loading || undefined,
            ...(selected ? { 'aria-pressed': true } : null),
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
          // Vertical padding lets a wrapped label at 2.0x type grow the box
          // rhythmically instead of touching its edges.
          paddingVertical: theme.spacing.sm,
        },
        colors.border ? { borderWidth: theme.hairline, borderColor: colors.border } : null,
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
        // The fill wash half of the one press-feedback system. The scale
        // half is the wrapper's animated style (see `pressScale` above) —
        // no transform here, and no opacity dimming, which washed fills
        // below their tested contrast instead of communicating press.
        pressed && !isDisabled ? { backgroundColor: pressedFill } : null,
      ]}
    >
      <View style={styles.content}>
        {/* Loading renders the spinner *alongside* the retained label in
              the fixed leading slot, never as a spinner-only box replacing
              label+leading (#11): the label's width stays reserved, so a
              shrink-wrapped button (Settings 'Re-verify key', Connect
              'Try again') cannot collapse to spinner width when loading
              flips, and the leading→spinner swap keeps the same slot. */}
        {loading ? (
          <View style={styles.leadingSlot}>
            <ActivityIndicator size="small" color={colors.fg} />
          </View>
        ) : leading ? (
          <View style={styles.leadingSlot}>{leadingGlyph}</View>
        ) : null}
        <Text
          variant={size === 'sm' ? 'caption' : 'bodyStrong'}
          style={[styles.label, { color: colors.fg }]}
          numberOfLines={undefined}
        >
          {label}
        </Text>
      </View>
    </Pressable>
  );

  // The wrapper is the box the parent lays out in both branches (`block`
  // and the caller's `style` land on it); only the animated branch scales
  // it. On the plain branch the Pressable receives no press handlers at
  // all — there is no shared value for them to drive.
  if (pressScaleStyle !== null) {
    return (
      <Animated.View style={[pressScaleStyle, block ? styles.block : null, style]}>
        {pressable}
      </Animated.View>
    );
  }
  return <View style={[block ? styles.block : null, style]}>{pressable}</View>;
}

const styles = StyleSheet.create({
  base: {
    // Stretch to fill the scaling wrapper, expanded or shrink-wrapped —
    // the wrapper, not the Pressable, is the box the parent lays out.
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
  },
  block: { alignSelf: 'stretch' },
  content: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 },
  // Fixed 20pt slot (the `small` ActivityIndicator's size) shared by the
  // leading glyph and the loading spinner, so swapping one for the other
  // does not resize the button. `minWidth`, so a wider custom leading still
  // lays out instead of clipping.
  leadingSlot: {
    minWidth: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // A long label ("Delete permanently" in a half-width sheet row) wraps and
  // grows the minHeight box rather than ellipsizing — a 320pt phone has
  // about 138pt for each half of a two-button row, and `bodyStrong` needs
  // more than that for the longest labels in the app. Truncation at any size
  // hides the action's meaning; wrapping does not.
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
 * A square icon-only control. Sized to the 44pt touch minimum regardless of
 * the glyph, and given an explicit accessibility label — an icon-only button
 * is otherwise announced as just "button". Forwards its ref to the host
 * `Pressable` (the `ListRow`/`Button` pattern) so a caller can
 * `setAccessibilityFocus` this exact control when a sheet it invoked
 * dismisses.
 */
export const IconButton = forwardRef<View, IconButtonProps>(function IconButton(
  { children, onPress, label, accessibilityHint, disabled = false, size = 44, style, testID },
  ref
) {
  const theme = useTheme();
  // Disabled glyphs re-tone to `textDisabled` instead of the old blanket
  // 0.4 container opacity (which blended the glyph to ~1.9:1, under the
  // non-text floor the tokens pin). `Icon` children take the disabled tone
  // here so a caller passing a default `tone="secondary"` glyph still reads
  // disabled; other children keep their own contract.
  const glyphs = disabled
    ? React.Children.map(children, (child) => {
        if (React.isValidElement(child) && child.type === Icon) {
          return React.cloneElement(child, { tone: 'disabled', color: undefined } as never);
        }
        return child;
      })
    : children;
  // Web gets a real 44pt box (no hitSlop expansion to rely on); native keeps
  // the requested visual size and reaches 44pt via hitSlop derived from it.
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
        pressed && !disabled ? { backgroundColor: theme.colors.surfacePressed } : null,
        hovered && !disabled && !pressed ? { backgroundColor: theme.colors.surfacePressed } : null,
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
