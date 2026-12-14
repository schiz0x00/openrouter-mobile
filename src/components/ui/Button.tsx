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
  /**
   * Renders the label with tabular figures, for labels whose figures tick
   * (e.g. a Retry-After countdown): the digits stop changing width every
   * second. Off by default, so ordinary labels keep proportional figures.
   */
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
 * One stable host tree for every state — deliberately no animated/plain
 * branch.
 *
 * The earlier split (animated only when enabled + motion allowed, plain
 * otherwise) saved one shared value and wrapper per disabled/Reduce-Motion
 * button, but the two branches wrapped the `Pressable` in different host
 * types (`Animated.View` vs `View`) under different component types, so
 * *every* crossing — pressing a button whose parent flips `loading` on,
 * a failed retry flipping it back, Reduce Motion settling or flipping
 * mid-session — unmounted and remounted the focused `Pressable`. On web
 * the focused DOM node was destroyed (focus fell to `<body>` and Tab
 * restarted at the top of the screen); on native, the VoiceOver/TalkBack
 * accessibility element vanished and focus reset. Layout was identical
 * across the swap; focus was not, and every primary action (Save, Create
 * key, Connect, every `ErrorState` "Try again") crosses it on activation.
 *
 * So `Button` now always renders the same component type, always
 * allocating the press-scale shared value and always wrapping in
 * `Animated.View`; only the *animation* is gated — `onPressIn` is a no-op
 * while disabled/loading or Reduce Motion is on, and an effect settles
 * the scale back to 1 the moment animation becomes unavailable (e.g.
 * `loading` flips on mid-press). The `Pressable` node identity — and with
 * it web keyboard focus and native accessibility focus — survives every
 * `disabled`/`loading`/`reduceMotion` flip. The per-instance shared-value
 * cost the branch existed to avoid is accepted: it is one value per
 * mounted `Button` (not per list row), and a disabled-at-rest button
 * never moves it off 1.
 *
 * Deliberately no `React.memo`: callers pass often-unstable `style`/
 * `leading` identities, so a shallow compare would rarely hit, and the
 * React Compiler already caches unchanged elements.
 *
 * The forwarded ref is threaded to the Pressable in `ButtonSurface` so
 * `Sheet`'s `returnFocus` can capture the exact invoker button and land
 * accessibility focus back on it after `onDismiss` (the `ListRow`
 * forwardRef pattern in `Controls.tsx`). Without it there is no node
 * handle for the button itself — a `testID` reaches the host, but a
 * testID is not a focus target — and Button-invoked sheets (e.g. the keys
 * create-key sheet) fell back to focusing a pinned title.
 */
export const Button = forwardRef<View, ButtonProps>(function Button(props, ref) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  // Read here (not in the hook-free `ButtonSurface`) so the sheet/elevated
  // fill step below stays a palette decision from props.
  const surfaceLevel = useContext(SurfaceLevelContext);
  const isDisabled = (props.disabled ?? false) || (props.loading ?? false);
  // The press scale may only move while a press can actually animate.
  // Gating the handlers (rather than the branch) is what keeps the host
  // tree stable across disabled/loading/Reduce-Motion crossings.
  const canPressAnimate = !isDisabled && !reduceMotion;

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
  // unwrapped button in every state.
  const pressScale = useSharedValue(1);

  // The press handlers are defined before the settle effect below on
  // purpose: the compiler's immutability rule treats a shared value used
  // in an effect (or listed as a dependency) as frozen for everything
  // after that effect, and these UI-thread mutations are the shared
  // value's whole job (the `TimeSeriesChart` gesture-callback precedent —
  // `useSharedValue` is a stable ref mutated outside React by design).
  const handlePressIn = () => {
    if (!canPressAnimate) return;
    pressScale.value = withTiming(theme.press.scale, {
      duration: theme.motion.duration.fast,
      easing: easeOut(theme),
    });
  };
  const handlePressOut = () => {
    // Always settles toward 1, including a release that lands after the
    // button became disabled mid-press (the settle effect below may
    // already have snapped it there; re-targeting 1 is a no-op then).
    pressScale.value = withTiming(1, {
      duration: theme.motion.duration.fast,
      easing: easeOut(theme),
    });
  };

  // Settle to rest the moment animation becomes unavailable — `loading`
  // flipping on mid-press, or Reduce Motion turning on — so a button can
  // never sit scaled-down in a state that must not animate. Cancel first:
  // assigning over a running `withTiming` without cancelling can leave the
  // in-flight animation to write next.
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

/**
 * The rendering: palette, dimensions and the Pressable itself. Hook-free —
 * the theme and the (already-gated) press handlers arrive as props from
 * `Button`. The wrapper is always an `Animated.View` and is the box the
 * parent lays out (`block`/`style` land on it), so neither layout nor host
 * identity moves when `disabled`/`loading`/Reduce Motion flips.
 */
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
  /** Forwarded ref for the host `Pressable` (Sheet `returnFocus` target). */
  hostRef?: React.Ref<View>;
  theme: ReturnType<typeof useTheme>;
  surfaceLevel: React.ContextType<typeof SurfaceLevelContext>;
  /** The animated wrapper's style — always present (stable host tree). */
  pressScaleStyle: React.ComponentProps<typeof Animated.View>['style'];
  onPressIn?: () => void;
  onPressOut?: () => void;
}) {
  const isDisabled = disabled || loading;

  // Elevated ground (a sheet panel, an `elevated` Surface): the resting
  // secondary fill `surfacePressed` is 1.02:1 (dark) / 1.15:1 (light)
  // against `surfaceElevated` — the full-width Cancel block was
  // fill-identical to the panel and read as plain text, and secondary
  // carries no border at any level to save it. On elevated ground only:
  // secondary rests one step further out (`track`: 1.11:1 dark / 1.27:1
  // light vs elevated) and gains a `borderStrong` hairline (1.37:1 dark /
  // 1.65:1 light vs elevated), so the boundary reads even where the fill
  // step is subtle. Disabled keeps the `surfacePressed` fill on purpose:
  // `textDisabled` clears 3:1 on it in both themes (3.32 dark / 3.28
  // light) but falls to 2.57:1 on the lighter elevated step a pressed
  // fill wants — so disabled gets the border, not the lighter fill.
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

  // Disabled must never read as the accent at 45% opacity (the old paint):
  // it renders exactly like a disabled secondary — sunken fill, disabled ink.
  // `filledDanger` inverts `surface` under the danger fill, which clears
  // contrast in both themes (#fff on light danger, near-black on dark danger).
  const colors = isDisabled
    ? {
        bg: theme.colors.surfacePressed,
        fg: theme.colors.textDisabled,
        border: elevatedBorder,
      }
    : filledDanger
      ? { bg: theme.colors.danger, fg: theme.colors.surface, border: undefined }
      : { ...baseColors, border: baseColors.border ?? elevatedBorder };

  // A leading `Icon` with neither an explicit `color` nor an explicit
  // non-default `tone` inherits `Icon`'s default `tone="secondary"`
  // (textSecondary) — invisible-to-weak on a primary button's accent fill,
  // and wrong on every palette (destructive ink, filledDanger's surface
  // ink, disabled ink). Re-tone exactly those glyphs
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

  // Press/hover wash. A secondary button *rests* on `surfacePressed`, so
  // washing it with the same colour gave its presses (and every web hover,
  // and every Reduce-Motion press, where scale never moves) zero feedback
  // — the `Chip` neutral precedent (`Display.tsx`) steps one token beyond
  // the resting fill for exactly this reason. Secondary therefore steps to
  // `track` (one step beyond `surfacePressed` in both themes; the `text`
  // ink clears AA on it by a wide margin). `filledDanger` rests on
  // `danger`, so it likewise steps one token deeper (`dangerPressed`,
  // whose surface ink stays ≥4.5:1 — pinned in `tokens.test.ts`); washing
  // it with `danger` itself left every destructive confirm with no fill
  // change under Reduce Motion or web hover. Ghost/destructive rest
  // transparent, so `surfacePressed` *is* a visible wash for them and
  // stays. Disabled gets no wash (guarded here so the token choice stays
  // honest if that ever changes).
  // On elevated ground the wash must step beyond the elevated resting
  // fills above, not back to `surfacePressed` (1.02:1 dark vs the panel —
  // the press vanished). Enabled inks clear AA on both steps chosen here:
  // dark `borderStrong` carries `text` at 9.85:1, `accent` at 10.93:1 and
  // `danger` at 4.66:1; light `surfacePressedSunken` carries `text` at
  // 14.14:1. Light ghost/destructive keep `surfacePressed` — it is the
  // only existing light step where `accent` still clears 4.5:1 (4.58;
  // `track` measures 4.14), so its wash stays subtle rather than failing
  // text contrast for the duration of a hover/press.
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
      {...(Platform.OS === 'web'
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
          // Hidden from assistive tech (the `States` silent-pulse house
          // pattern): on web RNW's ActivityIndicator is an unnamed
          // `role="progressbar"` — a stray nameless stop nested inside
          // this button, on top of the busy state the Pressable already
          // conveys (`accessibilityState.busy` / `aria-busy` above). The
          // wrapper hides the subtree natively; RNW does not map
          // `accessibilityElementsHidden` to the DOM, so `aria-hidden`
          // rides along on web.
          <View
            style={styles.leadingSlot}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...(Platform.OS === 'web'
              ? ({ 'aria-hidden': true } as Record<string, unknown>)
              : null)}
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

  // The wrapper is always an `Animated.View` — the box the parent lays out
  // (`block` and the caller's `style` land on it) — in every state. The
  // press handlers above are gated in `Button`, so when animation is
  // unavailable the shared value simply never leaves 1. Keeping one host
  // type here (never swapping `Animated.View` ↔ `View`) is what preserves
  // the inner Pressable's node identity across disabled/loading flips.
  return (
    <Animated.View style={[pressScaleStyle, block ? styles.block : null, style]}>
      {pressable}
    </Animated.View>
  );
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
  // The enclosing surface level picks the pressed fill (the `ListRow`
  // precedent in `Controls.tsx`): an IconButton resting on a sunken well —
  // the TextField eye/clear toggles — pressing to `surfacePressed` was
  // ~1.04:1 against `surfaceSunken` in light, i.e. invisible, so only the
  // resulting reveal/clear proved the tap had landed. On sunken ground it
  // steps to `surfacePressedSunken` instead.
  const surfaceLevel = useContext(SurfaceLevelContext);
  // Elevated ground (sheet Close buttons): `surfacePressed` is 1.02:1
  // (dark) / 1.15:1 (light) against `surfaceElevated`, so the press/hover
  // wash vanished on the panel. Step out the same way elevated secondary
  // Buttons do — dark `borderStrong` (1.37:1 vs elevated; the secondary
  // glyph ink on it measures 4.29:1), light `surfacePressedSunken`
  // (1.41:1 vs white; glyph 5.50:1).
  const pressedFill =
    surfaceLevel === 'sunken'
      ? theme.colors.surfacePressedSunken
      : surfaceLevel === 'elevated'
        ? theme.name === 'dark'
          ? theme.colors.borderStrong
          : theme.colors.surfacePressedSunken
        : theme.colors.surfacePressed;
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
