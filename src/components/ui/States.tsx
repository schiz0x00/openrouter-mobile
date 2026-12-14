/**
 * Loading, empty, error and gated states.
 *
 * A data screen is mostly these, so they get the same care as the data view.
 * The rules:
 *   - a skeleton that matches the *shape* of the content. There is no
 *     full-screen spinner anywhere in this file, and there is not one to add:
 *     §6.9's first-load row is "Skeleton shaped like the real content at the
 *     real height — (never a centred spinner)" and §10 A17 lists a centred
 *     spinner as an anti-goal. A spinner tells the user nothing about what is
 *     coming, and a skeleton that is the wrong height is worse than a spinner
 *     because it promises a layout and then breaks the promise.
 *   - an empty state that says what would put data here and offers the action
 *   - an error state that says what went wrong, whether retrying helps, and
 *     gives the retry — never just "Something went wrong"
 *   - a gated state for a capability the current credential does not have,
 *     which is *not* an error and must not look like one — that surface is
 *     `ManagementGate` (`NoKeyState`-based, wired with its destinations);
 *     there is deliberately no second, unwired gate primitive here
 *   - a set of **one-line** notices for the states where data is already on
 *     screen and must stay there: refresh in flight, refresh failed, stale,
 *     offline, partially loaded. These never replace the content and never
 *     become a card or a modal.
 */

import React from 'react';
import {
  AccessibilityInfo,
  I18nManager,
  Platform,
  Pressable,
  StyleSheet,
  Text as RNText,
  View,
  findNodeHandle,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  makeMutable,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

import { useRetryDeadlineNow } from '../../hooks/useRetryWaiting';
import { useIsAppActive, useTabFocused } from '../../hooks/useTabWarm';

import { displayRemedy, type ApiError } from '../../lib/api/errors';
import { CREDITS_URL, KEYS_URL, MANAGEMENT_KEYS_URL } from '../../lib/api/capabilities';
import { openExternal } from '../../lib/external';
import {
  formatLastUpdated,
  formatRelative,
  formatWaitDuration,
  formatWaitDurationSpelled,
} from '../../lib/format/dates';
import { easeInOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Button } from './Button';
import { Surface, type SurfaceLevel } from './Surface';
import { Icon, RowChevron, RowExternal, type IconName } from './Icon';
import { Text, type TextTone } from './Text';
import { useDisplayFontScale } from './useDisplayFontScale';

// Re-exported so a screen naming a Retry-After wait in its own copy (Connect's
// retry-after hint) shares the one bounded dialect instead of a local copy;
// the implementation lives in `lib/format/dates` beside `formatCountdown`.
export { formatWaitDuration };

const AnimatedView = Animated.createAnimatedComponent(View);

/** §6.9's empty-state icon size, and the fixed height of the refresh line. */
const STATE_ICON_SIZE = 28;
const REFRESH_LINE_HEIGHT = 2;
/** §6.9: the stale line "switches to `warning` past 15 min". */
const STALE_WARNING_MS = 15 * 60 * 1000;

/** Freshness/footnote lines render at the `footnote` token (13/18/400). */

/**
 * The user's font scale (1 at default Dynamic Type), for sizing *placeholder
 * boxes and reserved slots* that stand in for real text. RN scales a `Text`'s
 * line height by `fontScale` but never scales a dp style value, so a slot
 * reserving a raw token line height matches the real text only at 1x — at
 * 2x the real line is twice the slot and toggling it in shifts everything
 * below by a full line, which is the shift the slot exists to prevent.
 * Multiply token line heights by this wherever a `View`/block reserves the
 * space a text line will occupy (the `Stat` delta-slot precedent reserves
 * with a real glyph instead; either scales, a raw dp number does not).
 * Exported so a screen reserving a line-box slot (the generation detail's
 * payload placeholder) shares this rule instead of duplicating it.
 */
export function useScaledLineHeight(lineHeight: number): number {
  // The shared primitive subscription (`useDisplayFontScale`), not
  // `useWindowDimensions`: a fresh dimensions object per change re-rendered
  // every skeleton slot (including in blurred tabs) on resize ticks where
  // the scale had not moved.
  const fontScale = useDisplayFontScale();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return lineHeight * scale;
}

/* ------------------------------------------------------------- skeleton -- */

/**
 * Whether an ancestor `SkeletonPulse` already owns the region's one
 * animation. `true` means an ancestor pulse provides the shared pulse:
 * compound skeletons (`SkeletonList` et al.) then render plain static
 * blocks, and a nested `SkeletonPulse` renders only its accessibility
 * shell (below) — it owns no shared value or `withRepeat` of its own, and
 * it must not re-apply an animated opacity either: ancestry already
 * pulses the subtree once, and a second opacity multiplies the trough
 * (0.75 × 0.75 ≈ 0.56, under the `PULSE_TROUGH` contrast floor).
 */
const PulseContext = React.createContext(false);

/**
 * One animation for a whole group of skeletons.
 *
 * Every `Skeleton` used to own a shared value and an infinite `withRepeat`, so
 * a first-load screen — the Overview's skeleton is fourteen blocks, a
 * `SkeletonList` of eight rows is thirty-two — ran dozens of concurrent
 * UI-thread animations, each writing an opacity to its own native node every
 * frame. On a low-end phone that is a measurable share of the frame budget
 * spent on placeholders. A pulse wraps the group in a single animated view,
 * so the group costs one animation and one native prop write per frame, and
 * the blocks inside are plain views. `SkeletonList`, `SkeletonStats`,
 * `SkeletonChart` and `SkeletonBars` wrap themselves — or join this pulse
 * when one is already above them — and a screen composing bare `Skeleton`s
 * wraps them in one of these. A bare `Skeleton` with no pulse above it is
 * deliberately *static*: the old fallback (each block wrapping itself in
 * its own infinite pulse, with its own "Loading" announcement) turned a
 * cluster of adjacent blocks into dozens of independent, visibly desynced
 * animations, which is the exact cost this grouping exists to remove. One
 * animation per loading region, declared by the region — never per block.
 *
 * Nesting is context-aware: a `SkeletonPulse` inside another joins the
 * ancestor's animation (it renders only its accessibility shell — no own
 * shared value, no `withRepeat`, no re-applied animated opacity), so a
 * region can compose labelled sub-regions and still run exactly one
 * animation. The outermost pulse is the context provider, and a *silent*
 * provider (`accessibilityLabel={null}`) never hides its subtree from
 * assistive tech — a hero's "Loading" stop or a `SectionHeader` inside it
 * must survive; subtree-hiding is reserved for silent *leaf* (nested)
 * pulses, whose content is skeleton blocks inside an already-labelled
 * region.
 */
/**
 * The pulse trough and peak. The floor is a contrast floor, not an aesthetic
 * choice: at the old 0.55 trough the light skeleton fill blended to within a
 * few RGB points of the card behind it and loading read as a blank screen.
 * 0.75 keeps the trough at ≥1.2:1 against `surface` for the skeleton token's
 * paired themes, and reduced motion rests at the midpoint rather than the
 * trough.
 */
const PULSE_TROUGH = 0.75;
const PULSE_PEAK = 1;
const PULSE_REST = 0.85;

/**
 * The ONE pulse shared by every outermost `SkeletonPulse` in the app,
 * refcounted by ACTIVE pulses. A screen composing several sibling pulses
 * (the Overview skeleton's six, Usage's six) used to run one infinite
 * `withRepeat` per pulse — six concurrent UI-thread opacity animations,
 * each writing its own native node every frame, for what reads as a single
 * app-wide "loading" breath. Now there is exactly one shared value and at
 * most one running animation for the whole app: the first ACTIVE pulse
 * (tab focused, app active, Reduce Motion off) claims it (0→1) and starts
 * it, every other active pulse merely reads the same value in its animated
 * style, and the last active claim released (1→0 — by blur, backgrounding,
 * Reduce Motion, or unmount) cancels it and rests the value. A mounted but
 * blurred/backgrounded pulse holds no claim, so a `withRepeat(-1)` never
 * keeps evaluating for a skeleton in a tab nobody is looking at — the
 * round-8 mount refcount cancelled only when EVERY pulse unmounted, which
 * NativeTabs (keeping every tab mounted) made effectively never, so the
 * infinite loop ran invisibly for the session. Created lazily through
 * `makeMutable` (the hook-free factory `useSharedValue` wraps) so no
 * component instance owns an allocation, and kept for the app's lifetime
 * once created — cancelling at zero is what stops the work, not recreating
 * the value.
 */
let pulseOpacityShared: SharedValue<number> | null = null;
/** Pulses currently holding the shared pulse (focused, app active, motion on). */
let pulseActiveCount = 0;
/** Whether the shared pulse's `withRepeat` is currently running (any pulse). */
let pulseAnimationRunning = false;

function sharedPulseOpacity(): SharedValue<number> {
  if (pulseOpacityShared === null) {
    pulseOpacityShared = makeMutable(PULSE_TROUGH);
  }
  return pulseOpacityShared;
}

type SkeletonPulseProps = {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  /**
   * Announced for the group. Defaults to "Loading". Pass a distinct label
   * ("Loading top models") when several pulses share a screen, or `null`
   * when an enclosing element already names the region — `null` silences
   * this pulse's own stop (an explicit `undefined` would just re-trigger
   * the default, so it can never silence a pulse). A silent *outermost*
   * pulse still provides the region's animation without hiding its
   * descendants; only a silent nested leaf pulse hides its subtree.
   */
  accessibilityLabel?: string | null;
};

export function SkeletonPulse(props: SkeletonPulseProps) {
  // Context-aware nesting (see `PulseContext`): inside an ancestor pulse
  // this renders only its accessibility shell — the ancestor's single
  // animation already pulses the subtree, so a second shared value +
  // `withRepeat` here would burn a second full-region animation per frame
  // on a low-end phone, and re-applying an animated opacity would square
  // the trough below the contrast floor.
  const pulsingAncestor = React.useContext(PulseContext);
  return pulsingAncestor ? (
    <NestedSkeletonPulseShell {...props} />
  ) : (
    <AnimatingSkeletonPulse {...props} />
  );
}

/**
 * A nested pulse's accessibility shell: a plain (non-animated) view
 * carrying this pulse's own label — or, when silent, hiding its subtree.
 * Hiding is reserved for this leaf case: the shell sits inside an
 * already-animating, already-labelled region, so hiding skeleton blocks
 * costs no stop, while the outermost silent pulse (the context provider)
 * must never hide accessible descendants such as a hero "Loading" stop
 * or `SectionHeader`s. No shared value, no `withRepeat`, and no animated
 * style — `style` is applied exactly as given.
 */
function NestedSkeletonPulseShell({
  children,
  style,
  accessibilityLabel = 'Loading',
}: SkeletonPulseProps) {
  const silent = accessibilityLabel === null;
  return (
    <PulseContext.Provider value>
      <View
        accessible={!silent}
        accessibilityLabel={silent ? undefined : accessibilityLabel}
        // Web only, the outermost pulse's rule: RNW drops `accessible` and
        // maps the label to a bare `aria-label` on a generic div, and
        // generic-role naming is prohibited — `progressbar` is a named
        // role, so the same label is discoverable there.
        accessibilityRole={Platform.OS === 'web' && !silent ? 'progressbar' : undefined}
        accessibilityElementsHidden={silent}
        importantForAccessibility={silent ? 'no-hide-descendants' : undefined}
        // RNW does not map `accessibilityElementsHidden` to the DOM, so the
        // silent leaf needs the web `aria-hidden` mirror the house
        // pattern (`Icon`, `ToggleRow`) uses.
        {...(silent && Platform.OS === 'web'
          ? ({ 'aria-hidden': true } as Record<string, unknown>)
          : null)}
        style={style}
      >
        {children}
      </View>
    </PulseContext.Provider>
  );
}

/**
 * The outermost pulse: the region's `PulseContext` provider (every nested
 * pulse/compound skeleton joins it), animated by the ONE module-level
 * shared pulse (`pulseOpacityShared`, refcounted above) that every
 * outermost pulse in the app reads — sibling outermost pulses on one
 * screen (the Overview/Usage skeletons' six each) therefore share a single
 * running animation instead of one per pulse, while each keeps its own
 * accessibility label/stop. A silent outermost pulse sets no stop of its
 * own but also hides nothing — descendants keep their own stops (see the
 * provider note on `SkeletonPulse` above); its skeleton children hide
 * themselves (`Skeleton`'s own `accessibilityElementsHidden`).
 */
function AnimatingSkeletonPulse({
  children,
  style,
  accessibilityLabel = 'Loading',
}: SkeletonPulseProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const active = focused && appActive;
  // The module-level shared pulse: every outermost pulse reads the same
  // value (see `sharedPulseOpacity` above), so N sibling pulses cost one
  // animation, not N. Per-region labels below are untouched — only the
  // animated value is shared.
  const opacity = sharedPulseOpacity();
  // Motion tokens through a ref (`ToggleRow` pattern): `theme` identity
  // changes on a flip but the easing tokens are constants in both themes, so
  // `theme` in the loop deps cancelled and restarted the infinite pulse,
  // resetting its phase on every flip.
  const themeRef = React.useRef(theme);
  React.useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  // Claim lifecycle, one effect keyed on the claim's own inputs: becoming
  // active (focused + app active + motion allowed) increments the claim
  // count and the 0→1 claim starts the shared `withRepeat`; losing any of
  // those — blur, backgrounding, Reduce Motion, or unmount — runs this
  // effect's cleanup, which decrements and the 1→0 release cancels + rests
  // the value at the trough. The cleanup is returned ONLY on the counted
  // path, so an instance that never claimed (mounted blurred, or under
  // Reduce Motion) releases nothing on unmount — no double-decrement, and
  // a starter unmounting while a blurred sibling stays mounted cannot
  // strand the loop, because the blurred sibling never held a claim to
  // keep it alive. A second active sibling's increment touches nothing, so
  // the running phase is preserved (`RefreshLine`'s cancel-on-inactive
  // contract, shared app-wide instead of per instance).
  React.useEffect(() => {
    const shared = sharedPulseOpacity();
    if (reduceMotion) {
      // Reduce Motion is app-global, so every pulse sees it: resting the
      // shared value here cannot strand a sibling that wanted the pulse.
      // The previous run's cleanup already cancelled on the transition
      // in, so only cancel when a loop is actually running (first mount
      // under Reduce Motion, or a sibling that started it).
      if (pulseAnimationRunning) {
        cancelAnimation(shared);
        pulseAnimationRunning = false;
      }
      shared.value = PULSE_REST;
      return;
    }
    if (!active) {
      // Blurred/backgrounded: hold no claim and touch nothing. If this
      // instance was the starter, the previous run's cleanup already
      // released the last claim — cancelling and resting the loop — so
      // nothing keeps animating for a tab nobody can see until this effect
      // re-runs on refocus and re-claims cleanly.
      return;
    }
    pulseActiveCount += 1;
    if (pulseActiveCount === 1) {
      pulseAnimationRunning = true;
      shared.value = withRepeat(
        withSequence(
          withTiming(PULSE_PEAK, { duration: 750, easing: easeInOut(themeRef.current) }),
          withTiming(PULSE_TROUGH, { duration: 750, easing: easeInOut(themeRef.current) })
        ),
        -1,
        false
      );
    }
    return () => {
      pulseActiveCount -= 1;
      if (pulseActiveCount === 0) {
        cancelAnimation(shared);
        pulseAnimationRunning = false;
        shared.value = PULSE_TROUGH;
      }
    };
  }, [reduceMotion, active]);

  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  const silent = accessibilityLabel === null;
  return (
    <PulseContext.Provider value>
      <AnimatedView
        accessible={!silent}
        accessibilityLabel={silent ? undefined : accessibilityLabel}
        // Web only: RNW drops `accessible` and maps the label to a bare
        // `aria-label` on a generic div, and generic-role naming is
        // prohibited — browsers/AT discard it, so a web screen reader got
        // no "Loading" stop at all. `progressbar` is a named role (the
        // `RefreshLine` precedent in this file), so the same label is
        // discoverable there; native keeps its plain label behaviour.
        accessibilityRole={Platform.OS === 'web' && !silent ? 'progressbar' : undefined}
        // Deliberately no `accessibilityElementsHidden` / `aria-hidden`
        // here, silent or not: this outermost pulse is the context
        // provider, and hiding its subtree would swallow accessible
        // descendants (a hero's own "Loading" stop, `SectionHeader`s)
        // that are not this pulse's to silence. Subtree-hiding is the
        // nested leaf shell's job (`NestedSkeletonPulseShell`); skeleton
        // blocks hide themselves either way.
        style={[animatedStyle, style]}
      >
        {children}
      </AnimatedView>
    </PulseContext.Provider>
  );
}

export function Skeleton({
  width,
  height = 14,
  radius,
  style,
}: {
  width?: number | `${number}%`;
  height?: number;
  radius?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  // Static by construction, pulsed or not: the pulse (if any) is owned by
  // the enclosing `SkeletonPulse` region. A self-wrapping fallback here is
  // what made adjacent bare blocks animate independently and out of sync.
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        {
          width: width ?? '100%',
          height,
          borderRadius: radius ?? theme.radius.xs,
          backgroundColor: theme.colors.skeleton,
        },
        style,
      ]}
    />
  );
}

/**
 * A stack of skeleton lines matching a list row's proportions.
 *
 * Geometry mirrors `ListRow` (Controls.tsx) so rows do not grow when data
 * lands: the comfortable row is `minHeight 56` with `paddingVertical md`
 * (12+12), a 36-wide leading slot (Avatar's default size), and a body
 * (22) + `xxs` gap (2) + caption (18) text column — 66pt end to end, which
 * the blocks below reproduce box for box rather than at glyph height.
 */
export function SkeletonList({
  rows = 6,
  style,
  accessibilityLabel,
}: {
  rows?: number;
  style?: StyleProp<ViewStyle>;
  /** Defaults to "Loading"; `null` silences the pulse. Ignored inside an outer pulse. */
  accessibilityLabel?: string | null;
}) {
  const theme = useTheme();
  // Join an enclosing pulse instead of nesting a second one: an outer region
  // (the Overview's initial skeleton) already animates as one, and a nested
  // pulse would multiply opacity animations and deepen the trough.
  const pulsed = React.useContext(PulseContext);
  // Block heights are the line boxes the real row's texts will occupy, so
  // they scale with the user's type size (`useScaledLineHeight`): at 2x a
  // real ListRow text column is ~82dp, and 1x blocks (~42dp) would grow the
  // row by ~40dp the moment data lands.
  const bodyLineHeight = useScaledLineHeight(theme.type.body.lineHeight);
  const captionLineHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const groupStyle: StyleProp<ViewStyle> = [{ gap: theme.spacing.sm }, style];
  const content = Array.from({ length: rows }).map((_, i) => (
    <View
      key={i}
      style={[styles.skeletonRow, { minHeight: 56, paddingVertical: theme.spacing.md }]}
    >
      <Skeleton width={36} height={36} radius={theme.radius.sm} />
      <View style={styles.skeletonText}>
        <Skeleton width="55%" height={bodyLineHeight} />
        <Skeleton width="35%" height={captionLineHeight} style={{ marginTop: theme.spacing.xxs }} />
      </View>
      <Skeleton width={56} height={captionLineHeight} />
    </View>
  ));
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonPulse>
  );
}

/**
 * Matches the shape of a stat block at its real heights: the overline line
 * box is 14pt and the `title2` value line box is 30pt, with `Stat`'s own 6pt
 * gap between them. (The blocks used to be 10/26 — glyph heights rather than
 * line boxes — so every tile grew 8pt when the data landed.)
 */
export function SkeletonStats({
  count = 3,
  wrap = false,
  accessibilityLabel,
}: {
  count?: number;
  wrap?: boolean;
  /** Defaults to "Loading"; `null` silences the pulse. Ignored inside an outer pulse. */
  accessibilityLabel?: string | null;
}) {
  const theme = useTheme();
  const pulsed = React.useContext(PulseContext);
  const overlineLineHeight = useScaledLineHeight(theme.type.overline.lineHeight);
  const title2LineHeight = useScaledLineHeight(theme.type.title2.lineHeight);
  const groupStyle: StyleProp<ViewStyle> = wrap
    ? [{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.lg } as ViewStyle]
    : [styles.skeletonStats, { gap: theme.spacing.lg }];
  const content = Array.from({ length: count }).map((_, i) => (
    <View key={i} style={wrap ? styles.skeletonStatWrap : styles.skeletonStat}>
      <Skeleton width={56} height={overlineLineHeight} />
      <Skeleton width={84} height={title2LineHeight} style={{ marginTop: theme.spacing.xs + 2 }} />
    </View>
  ));
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonPulse>
  );
}

/** Relative bar heights for the chart skeleton's plot area. */
const SKELETON_CHART_BARS = [0.45, 0.7, 0.55, 0.85, 0.62] as const;

/**
 * A chart-shaped skeleton: a readout strip over a plot of bars on a
 * baseline, over an axis strip. `height` is the plot height (190pt is the
 * real chart's), and the readout/axis strips add their real 22pt each, so
 * the block the user sees while loading is the block the chart occupies —
 * a single solid rectangle promised a layout and then broke it by ~90pt.
 * One pulse, static bars: no extra animations for a placeholder.
 */
export function SkeletonChart({
  height = 190,
  accessibilityLabel,
}: {
  height?: number;
  /** Defaults to "Loading"; `null` silences the pulse. Ignored inside an outer pulse. */
  accessibilityLabel?: string | null;
}) {
  const theme = useTheme();
  const pulsed = React.useContext(PulseContext);
  const bodyLineHeight = useScaledLineHeight(theme.type.body.lineHeight);
  const groupStyle: StyleProp<ViewStyle> = { gap: theme.spacing.sm };
  const content = (
    <>
      <Skeleton width="42%" height={bodyLineHeight} />
      <View style={{ height, gap: theme.spacing.xs }}>
        <View
          style={{ flex: 1, flexDirection: 'row', alignItems: 'flex-end', gap: theme.spacing.sm }}
        >
          {SKELETON_CHART_BARS.map((fraction, i) => (
            <View
              key={i}
              style={{
                flex: 1,
                height: `${fraction * 100}%`,
                borderTopLeftRadius: theme.radius.xs,
                borderTopRightRadius: theme.radius.xs,
                backgroundColor: theme.colors.skeleton,
              }}
            />
          ))}
        </View>
        <View
          style={{
            height: 2,
            borderRadius: theme.radius.xs,
            backgroundColor: theme.colors.skeleton,
          }}
        />
      </View>
      <Skeleton width="100%" height={bodyLineHeight} />
    </>
  );
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonPulse>
  );
}

/**
 * The bar-row skeleton for a `RankedBars` breakdown, at the *real* ranked
 * row's metrics: the label reserves two caption lines capped at 1.3x (the
 * row's `maxFontSizeMultiplier` — `RankedBars`' `labelMinHeight`, so the
 * uncapped `useScaledLineHeight` must not be reused here), a 6pt header
 * margin, the 8pt track and 6pt row padding above/below — 62pt per row at
 * 1x, on the list's 8pt gap. The earlier one-line version undershot by a
 * line plus the padding, so every ranked section visibly grew ~24pt per row
 * when its data landed. (The old `SkeletonList` avatar rows are the shape
 * of a `ListRow`, and ranked rows are not list rows — the swap moved
 * everything below them.)
 */
export function SkeletonBars({
  rows = 3,
  style,
  accessibilityLabel,
}: {
  rows?: number;
  style?: StyleProp<ViewStyle>;
  /** Defaults to "Loading"; `null` silences the pulse. Ignored inside an outer pulse. */
  accessibilityLabel?: string | null;
}) {
  const theme = useTheme();
  const pulsed = React.useContext(PulseContext);
  const fontScale = useDisplayFontScale();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const labelHeight = Math.round(2 * theme.type.caption.lineHeight * Math.min(1.3, scale));
  const groupStyle: StyleProp<ViewStyle> = [{ gap: theme.spacing.sm }, style];
  const content = Array.from({ length: rows }).map((_, i) => (
    <View key={i} style={{ gap: 6, paddingVertical: 6 }}>
      <Skeleton width="45%" height={labelHeight} />
      <Skeleton height={8} radius={theme.radius.pill} />
    </View>
  ));
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonPulse>
  );
}

/* -------------------------------------------------------------- refresh -- */

/**
 * The refresh-with-data-on-screen line (§6.9): a 2 px `accent` rule pinned to
 * the top inset edge, and **no blocking UI at all**.
 *
 * It is deliberately the cheapest thing that can say "what you are reading is
 * being re-read". A modal, a dimming scrim or a spinner over live numbers all
 * interrupt a read the user has already paid for; a hairline at the edge says
 * the same thing without taking any of it away.
 *
 * Non-blocking by construction: `pointerEvents="none"` and an absolute fill at
 * the top, so it can never intercept the pull-to-refresh gesture that is
 * usually the reason it is on screen.
 */
export function RefreshLine({
  label = 'Refreshing',
  style,
}: {
  /** Announced while the line is showing. */
  label?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const active = focused && appActive;

  // Motion tokens through a ref (`ToggleRow` pattern): the easing tokens are
  // constants in both themes, so `theme` in the sweep deps cancelled and
  // restarted the infinite loop (sweep reset to 0) on every theme flip.
  const themeRef = React.useRef(theme);
  React.useEffect(() => {
    themeRef.current = theme;
  }, [theme]);
  // Indeterminate sweep. Under Reduce Motion the sweep is dropped entirely and
  // the rule simply sits there at full width — §6.8 is explicit that reduced
  // motion is not "turn everything off", but an indeterminate sweep is exactly
  // the moving thing that setting is asking us not to do.
  const sweep = useSharedValue(0);
  React.useEffect(() => {
    if (!active) {
      cancelAnimation(sweep);
      sweep.value = 0;
      return;
    }
    if (reduceMotion) {
      sweep.value = 1;
      return;
    }
    // Every step of a sequence must be an animation: Reanimated 4 calls
    // `onStart` on each one, and a bare `0` here threw "undefined is not a
    // function" on the UI runtime the first time any screen refreshed. The
    // instant reset is a zero-duration timing instead.
    sweep.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 700, easing: easeInOut(themeRef.current) }),
        withTiming(0, { duration: 0 })
      ),
      -1,
      false
    );
  }, [sweep, reduceMotion, focused, appActive, active]);

  // Directional, like every other travelling animation in the app
  // (`ProgressMeter`'s transform origin, `ToggleRow`'s signed thumb travel):
  // in RTL the segment anchors at the right (inline-start) edge and sweeps
  // leftwards — a positive-only translateX ran it against the reading
  // direction. The value is read in the worklet, but `I18nManager.isRTL` is
  // a launch-time constant, so closing over it is exact.
  const isRTL = I18nManager.isRTL;
  const animatedStyle = useAnimatedStyle(() => {
    const p = sweep.value;
    // Fade in/out at the pass ends so the loop's instant reset is not a hard
    // teleport: the segment is transparent exactly where it wraps.
    const fade = Math.max(0, Math.min(p / 0.15, (1 - p) / 0.15, 1));
    return {
      // A fixed third of the width travelling the full width: the rule is
      // always the same length and the edge it leaves from is always the
      // inline-start edge.
      transform: [{ translateX: `${p * 200 * (isRTL ? -1 : 1)}%` }],
      width: '33.33%',
      opacity: fade,
    };
  });

  return (
    <View
      testID="refresh-line"
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={undefined}
      style={[
        styles.refreshLine,
        { backgroundColor: reduceMotion ? theme.colors.accent : 'transparent' },
        style,
      ]}
      // Absolute at the top of whatever it is placed in — the caller pins it to
      // the screen's top inset edge. Full width when motion is reduced, so the
      // line still reads as "something is happening".
      pointerEvents="none"
    >
      {reduceMotion ? null : (
        <AnimatedView
          style={[
            isRTL ? styles.refreshSegmentRTL : StyleSheet.absoluteFill,
            animatedStyle,
            { backgroundColor: theme.colors.accent },
          ]}
        />
      )}
    </View>
  );
}

/* ------------------------------------------------------------- one line -- */

/**
 * Which of the four "data is on screen, but…" lines a screen is showing.
 *
 * A **discriminated union**, not four booleans, because §6.9's offline row says
 * the strip *replaces* the "Updated…" line rather than stacking on it — and
 * with four independent props that is a convention a caller gets wrong exactly
 * once and then ships two contradictory lines. With one `kind` there is no
 * arrangement of the props that renders both: the stale copy and the offline
 * copy are two arms of the same `switch`, so mutually exclusive is a type.
 */
export type FreshnessLineState =
  /** Data on screen, refreshed recently. "Updated 4m ago". */
  | { kind: 'current'; updatedAt: number }
  /** Cache is getting old. "Updated 4m ago", `warning` past 15 minutes. */
  | { kind: 'stale'; updatedAt: number }
  /** No network. "Offline · showing data from 4m ago". */
  | { kind: 'offline'; updatedAt: number }
  /** The refresh failed but the cache is valid. §6.9: do **not** replace the data. */
  | { kind: 'refreshFailed'; updatedAt: number };

export interface FreshnessLineProps {
  state: FreshnessLineState;
  /** Injected so the caller can own the tick; defaults to now. */
  now?: number;
  /** Already-formatted text appended to the line, e.g. " · Last 7 days". */
  suffix?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * The one-line freshness notice at 1x, wrapping at large type scales, never a
 * card and never a modal — it goes under the screen title, or above the
 * content when it is reporting a failure. The one-line rule (§6.9) is a 1x
 * layout goal; at 2.0x Dynamic Type the line wraps rather than ellipsizing
 * its suffix, matching Stat/ListRow precedent.
 *
 * All four variants render the same `footnote`-weight text in a single row, so
 * a screen can swap between them without the content underneath moving by a
 * different amount each time.
 */
export function FreshnessLine({ state, now, suffix = '', style }: FreshnessLineProps) {
  // The clock lives in a lazy initialiser rather than being read inline, for
  // two reasons: `Date.now()` in a render body is an impure read that makes
  // every re-render produce different text, and the caller that owns a ticking
  // "now" passes it in — which is the only way this line stays current without
  // every screen re-rendering on an interval. Same shape as the Overview's
  // freshness note.
  const fallbackNow = React.useState(() => Date.now())[0];
  const clock = now ?? fallbackNow;

  // One switch, four arms. Offline and stale are the same slot in §6.9's table
  // — the offline strip replaces the "Updated…" line rather than joining it —
  // so they cannot both be produced.
  const shownAt = Math.min(state.updatedAt, clock);
  let text: string;
  let tone: TextTone;
  switch (state.kind) {
    case 'offline':
      text = `Offline · showing data from ${formatRelative(shownAt, clock)}`;
      tone = 'info';
      break;
    case 'refreshFailed':
      text = `Couldn't refresh · showing data from ${formatRelative(shownAt, clock)}`;
      tone = 'danger';
      break;
    case 'stale': {
      text = formatLastUpdated(shownAt, clock);
      // §6.9: "switches to `warning` past 15 min". Not dismissible — a stale
      // figure the user cannot see the age of is the failure this prevents.
      tone = clock - shownAt > STALE_WARNING_MS ? 'warning' : 'tertiary';
      break;
    }
    case 'current':
      text = formatLastUpdated(shownAt, clock);
      tone = 'tertiary';
      break;
  }

  // No `alert` role here, by design: this line ticks (its relative age
  // mutates every minute), so a persistent live region on it re-announced
  // assertively forever on web/Android — and the one production caller
  // embedded it in a button, where an alert would nest. Announcing a
  // *transition* (offline, refresh-failed, crossing into the 15-minute
  // warning) is the caller's job (`FreshnessNote`'s focused-tab announcer),
  // fired once per flip rather than on every tick.
  return (
    <View style={style}>
      <Text variant="footnote" tone={tone}>
        {`${text}${suffix}`}
      </Text>
    </View>
  );
}

/**
 * "Showing previous window" — said in words under each section whose query
 * is serving the previous range's rows while the new ones load. The figures
 * stay at full contrast beside it; dimming text to signal staleness would
 * take it under readable contrast, so the caption carries the honesty and
 * the section's `busy` state the semantics. Shared by Overview and Usage,
 * the two screens with range switching over retained rows.
 *
 * **Always mounted, toggled with `visible`.** Conditionally mounting this
 * inserts a line (plus the parent's gap) on every range switch, shoving
 * everything below it down and then back up when the new window lands — the
 * primary interaction on both screens must not move the page. With
 * `visible={false}` it renders an empty slot at exactly the footnote line
 * height, hidden from assistive technology, so showing and hiding the text
 * is the only thing that changes. Headed sections that already carry the
 * state in their `SectionHeader` scope slot ("Previous window") should drop
 * the note entirely and let the scope swap in place instead.
 */
export function PreviousWindowNote({
  visible = true,
}: {
  /** Default true, for callers that mount it only while the note shows. */
  visible?: boolean;
}) {
  const theme = useTheme();
  // Scaled (`useScaledLineHeight`): the `Text` scales its line box with the
  // user's type size but a dp `minHeight` does not, so the raw token height
  // reserved a 1x slot for a 2x line and toggling the note in shifted the
  // section by a full line — the shift this slot exists to prevent.
  const minHeight = useScaledLineHeight(theme.type.footnote.lineHeight);
  if (!visible) {
    return (
      <View
        style={{ minHeight }}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      />
    );
  }
  return (
    <Text variant="footnote" tone="tertiary" style={{ minHeight }}>
      Showing previous window
    </Text>
  );
}

/**
 * The lazily-created singleton behind web `announce()` (below). Created on
 * first use rather than mounted by a root component, so every existing call
 * site gets a working web announcement without new plumbing at the app root;
 * it then lives for the page's lifetime as the one permanently-present live
 * region.
 */
let webAnnounceNode: HTMLElement | null = null;
let webAnnounceSuffix = false;

function webAnnounceRegion(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (webAnnounceNode && document.body?.contains(webAnnounceNode)) return webAnnounceNode;
  const node = document.createElement('div');
  node.setAttribute('aria-live', 'polite');
  node.setAttribute('aria-atomic', 'true');
  // Visually hidden but NOT display:none/visibility:hidden (which would drop
  // it from the accessibility tree): the `srOnly` treatment `TextField` and
  // Connect's `LiveRegion` already use for their web live regions.
  node.style.cssText =
    'position:absolute;width:1px;height:1px;left:-9999px;top:0;opacity:0;overflow:hidden;';
  (document.body ?? document.documentElement).appendChild(node);
  webAnnounceNode = node;
  return node;
}

/**
 * Announce a transient confirmation to assistive technology: a copy
 * succeeding, a search settling on "N of M match", a freshness line flipping
 * to offline, a rejected credential swapping the screen. Callers own the
 * timing (debounce search counts; announce state flips, not ticks); this
 * only guards the empty string.
 *
 * Platform-split, because the two do not share an implementation:
 * `AccessibilityInfo.announceForAccessibility` speaks on both iOS and
 * Android in RN 0.86 — but on web it is an *empty stub* in react-native-web,
 * so every announcement routed here was silently dropped there (the reason
 * `TextField`/Connect carry their own web aria-live regions). On web this
 * writes to the singleton visually-hidden `aria-live="polite"` region above
 * instead, and never calls `announceForAccessibility`, so nothing
 * double-speaks on any platform. The region is cleared then set, with a
 * trailing no-break space alternated on repeats, so announcing the *same*
 * message twice ("Daily cap saved" again) still re-announces rather than
 * being swallowed as an unchanged live-region value.
 */
export function announce(message: string): void {
  if (!message) return;
  if (Platform.OS === 'web') {
    const node = webAnnounceRegion();
    if (!node) return;
    webAnnounceSuffix = !webAnnounceSuffix;
    node.textContent = '';
    node.textContent = webAnnounceSuffix ? `${message} ` : message;
    return;
  }
  void AccessibilityInfo.announceForAccessibility(message);
}

/**
 * Empty the web singleton live region (and reset its suffix alternation),
 * keeping the node mounted for the next announcement. `announce()` writes
 * account-derived text into a permanent DOM node outside the React tree, so
 * without this the last announcement (a spend figure, a deleted guardrail's
 * name, a connect tier) would sit in the unlocked tab's DOM indefinitely —
 * surviving a credential wipe/disconnect that emptied every React surface.
 * The app root calls this on a credential-epoch change / disconnect
 * transition (web only; native announcements are transient and need no
 * clearing).
 */
export function clearAnnounceRegion(): void {
  if (Platform.OS !== 'web') return;
  webAnnounceSuffix = false;
  if (webAnnounceNode) webAnnounceNode.textContent = '';
}

/**
 * A first read that has not started because there is no connection: the
 * query is still pending and TanStack has paused it (or the device reports
 * offline). Screens branch on this to say "offline" with a retry instead of
 * holding a skeleton up indefinitely — the query resumes on reconnect, so
 * the skeleton would otherwise stand there with no explanation. One helper
 * so the branches cannot drift apart (some were open-coded seven ways).
 */
export function isOfflinePending(
  isPending: boolean,
  fetchStatus: 'fetching' | 'paused' | 'idle',
  online: boolean
): boolean {
  return isPending && (fetchStatus === 'paused' || !online);
}

/**
 * A footnote-sized inline text action: "Retry" beside the sentence it belongs
 * to, the docs link inside the gated card. Shared so they are the *same*
 * control — an accent label, a pressed state, and a 44 pt effective target
 * (the 13 pt `hitSlop` makes up the difference between the 18 pt line box and
 * the house minimum). On web `hitSlop` does not expand the DOM hit area the
 * way it expands a native responder, so the inline form takes a real 44 pt
 * box there instead and drops the slop. A bare `Text onPress` has none of
 * the three.
 *
 * `variant="row"` is the full-width form for a remedy that is the most
 * safety-relevant control on its screen (the Overview's "set a limit" link
 * was a ~26pt bare text tap): a 44pt-minimum surface row with a chevron,
 * `link` by default. There is no third one-off pattern.
 */
export function InlineLink({
  label,
  onPress,
  role = 'button',
  variant = 'inline',
  style,
  accessibilityHint,
  accessibilityLabel,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  /** `link` for a target outside the app, `button` for an in-app action. */
  role?: 'button' | 'link';
  variant?: 'inline' | 'row';
  style?: StyleProp<ViewStyle>;
  /** Where the action goes, for external targets ("Opens openrouter.ai…"). */
  accessibilityHint?: string;
  /**
   * Announced name when it must differ from the visible label (repeated
   * controls — several "Retry" links on one screen). Defaults to `label`,
   * so label-in-name holds wherever no override is passed.
   */
  accessibilityLabel?: string;
  /**
   * The action cannot run right now (e.g. a retry whose read is paused
   * offline): presses are dropped, the disabled state is announced, and the
   * ink drops to the disabled tone instead of looking tappable.
   */
  disabled?: boolean;
}) {
  const theme = useTheme();
  // Hover/pressed feedback is callback-driven in both variants, never
  // component state: the inline form's wash comes from its style callback's
  // `{hovered, pressed}` and its text treatment (accent-pressed ink +
  // underline) from its children-as-function `{hovered, pressed}` — the
  // same Pressability state the row form's wash already read. The old
  // `useState` pair re-rendered the whole link (and its parent subtree) on
  // every hover/press flip to repaint one label. The pressed feedback is
  // the hover treatment (accent-pressed ink + underline), never a container
  // opacity dim — dimming the light accent label dropped it to 2.99:1
  // pressed.
  const name = accessibilityLabel ?? label;
  // Web keyboard activation for the `link` role, both variants. RNW
  // renders a link-role Pressable as a div with NO anchor/`href`, and its
  // PressResponder handles Space only for button/buttonish roles while
  // explicitly suppressing `onPress` on keyup for role=link (assuming a
  // real anchor handles keys itself) — so on web Enter did nothing and
  // Space scrolled, dead for every keyboard/switch user while touch
  // clicks worked. The APG link pattern activates on Enter only (Space
  // scrolls), fired once on keydown: exactly-once is safe because RNW's
  // keyup suppression means no second `onPress` follows for a link.
  // Button-role links get no handler — RNW already activates those on
  // both Enter and Space, and a second one would double-fire. The
  // ToggleRow/Chip web `onKeyDown` spread pattern, with the disabled and
  // key-repeat guards.
  const webLinkKeyProps =
    Platform.OS === 'web' && role === 'link'
      ? ({
          onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
            if (e.key !== 'Enter' || disabled || e.repeat) return;
            e.preventDefault?.();
            onPress();
          },
        } as Record<string, unknown>)
      : null;
  if (variant === 'row') {
    return (
      <Pressable
        disabled={disabled}
        onPress={onPress}
        accessibilityRole={role}
        accessibilityLabel={name}
        accessibilityHint={accessibilityHint}
        accessibilityState={disabled ? { disabled: true } : undefined}
        {...webLinkKeyProps}
        style={({
          pressed,
          hovered: isHovered,
          focused,
        }: {
          pressed: boolean;
          hovered?: boolean;
          focused?: boolean;
        }) => [
          styles.inlineLinkRow,
          {
            minHeight: 44,
            backgroundColor: disabled
              ? theme.colors.surfaceSunken
              : pressed || isHovered
                ? theme.colors.surfacePressed
                : theme.colors.surface,
            borderWidth: theme.hairline,
            borderColor: theme.colors.borderStrong,
            borderRadius: theme.radius.md,
            paddingHorizontal: theme.spacing.md,
          },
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
        <Text
          variant="captionStrong"
          tone={disabled ? 'disabled' : 'accent'}
          style={styles.noticeText}
        >
          {label}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs }}>
          {/* A `link` row leaves the app, so it carries the external glyph
              before the chevron — the `ListRow` pairing (Controls.tsx). The
              chevron alone reserves "in-app navigation" in this design
              language, and the row's only production caller opens
              openrouter.ai in the browser. */}
          {role === 'link' ? (
            <RowExternal size={14} tone={disabled ? 'disabled' : 'tertiary'} />
          ) : null}
          {/* `RowChevron` flips itself in RTL (the `ListRow` pattern,
              Controls.tsx) — no manual scaleX wrapper here, which would
              double-flip it. */}
          <RowChevron size={16} tone={disabled ? 'disabled' : 'tertiary'} />
        </View>
      </Pressable>
    );
  }
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      accessibilityRole={role}
      accessibilityLabel={name}
      accessibilityHint={accessibilityHint}
      accessibilityState={disabled ? { disabled: true } : undefined}
      {...webLinkKeyProps}
      hitSlop={Platform.OS === 'web' ? 0 : 13}
      style={({
        pressed: cbPressed,
        hovered: cbHovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        Platform.OS === 'web' ? { minHeight: 44, justifyContent: 'center' } : null,
        // The web hover wash, for `Button`/`ListRow` parity: the same
        // `surfacePressed` fill their hover takes. Suppressed while pressed
        // (the text treatment below carries that state) and while disabled.
        cbHovered && !disabled && !cbPressed
          ? { backgroundColor: theme.colors.surfacePressed, borderRadius: theme.radius.sm }
          : null,
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
        // The caller's box, appended last like the row variant's: without
        // it a documented 44pt target (`style={{minHeight: 44,
        // justifyContent: 'center'}}`) was silently dropped on native,
        // where this branch previously returned only the web entries.
        style,
      ]}
    >
      {/* Children-as-function: Pressability already re-renders this subtree
          on hover/press flips, so the accent-pressed ink + underline below
          repaints only the label/glyph row instead of the whole link. */}
      {({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs }}>
          <RNText
            style={[
              styles.inlineLink,
              {
                color: disabled
                  ? theme.colors.textDisabled
                  : hovered || pressed
                    ? theme.colors.accentPressed
                    : theme.colors.accent,
                fontSize: theme.type.caption.fontSize,
                textDecorationLine: (hovered || pressed) && !disabled ? 'underline' : 'none',
              },
            ]}
          >
            {label}
          </RNText>
          {/* A `link` leaves the app, so it carries the external glyph inline
              too — the row variant's pairing (above). The accessible name is
              unchanged (`accessibilityLabel` on the Pressable), so the glyph
              is decoration on a name that already says where it goes.
              `RowExternal` flips itself in RTL like `RowChevron`. */}
          {role === 'link' ? (
            <RowExternal size={12} tone={disabled ? 'disabled' : 'accent'} />
          ) : null}
        </View>
      )}
    </Pressable>
  );
}

/**
 * The sentence a `PartialNotice` says for a failed read.
 *
 * The count template ("1 model failed to load") is only honest for genuinely
 * countable items. Most callers pass a *collective* noun with a count of 1 —
 * a refresh, a key list, an assignment count — and the naive template
 * rendered "1 refresh failed to load" / "1 cap list failed to load" on every
 * partial-failure surface. So: a bare "refresh" is a failed refresh, a
 * multi-word collective drops the count and reads as its own subject
 * ("Key list failed to load"), a trailing "refresh" names what could not be
 * refreshed, and only a single countable noun keeps the number. Callers that
 * want exact wording pass `phrase` and bypass all of this.
 */
function partialNoticeLabel(failedCount: number, noun: string, phrase?: string): string {
  if (phrase) return phrase;
  if (noun === 'refresh') return "Couldn't refresh";
  if (noun.endsWith(' refresh')) {
    return `Couldn't refresh the ${noun.slice(0, -' refresh'.length)}`;
  }
  if (failedCount === 1 && noun.includes(' ')) {
    return `${noun.charAt(0).toUpperCase()}${noun.slice(1)} failed to load`;
  }
  return `${failedCount} ${noun}${failedCount === 1 ? '' : 's'} failed to load`;
}

/**
 * §6.9's partial row: "Render what loaded, mark the gap **inline**, never a
 * modal." One line, in the flow of the content it is qualifying, with the
 * retry beside the sentence rather than below it.
 */
export function PartialNotice({
  failedCount,
  noun = 'item',
  onRetry,
  style,
  phrase,
  retryAccessibilityLabel,
  busy = false,
  paused = false,
  disabled = false,
  disabledUntil,
  alert = true,
  announceOnMount = false,
}: {
  failedCount: number;
  /**
   * What failed: a countable noun ("model") keeps the count template;
   * a collective ("refresh", "key list") reads as a subject instead.
   */
  noun?: string;
  onRetry?: () => void;
  style?: StyleProp<ViewStyle>;
  /** Ready-made label overriding the derived sentence. */
  phrase?: string;
  /**
   * Accessible name for the retry, for screens mounting several notices at
   * once ("Retry workspace names"). The visible text stays "Retry"; without
   * an override the name is derived from the notice's own sentence
   * ("Couldn't refresh the member list — Retry"), so rotor/buttons lists
   * never present identical "Retry" buttons that re-run different reads.
   */
  retryAccessibilityLabel?: string;
  /**
   * The retry's read is in flight. Disables the retry (with `paused`/
   * `disabled`) rather than leaving a live-looking link whose tap restarts
   * or races the request already running.
   */
  busy?: boolean;
  /**
   * The retry's read is paused (TanStack `fetchStatus === 'paused'`, i.e.
   * offline): `onRetry` would no-op until reconnect, so the retry renders
   * disabled instead of inviting a tap that literally does nothing.
   */
  paused?: boolean;
  /** The retry cannot run right now, for any caller-side reason. */
  disabled?: boolean;
  /**
   * Epoch-ms deadline until which the retry must not run (a server
   * `Retry-After`: pass `toApiError(error).retryAfterUntil`). The notice
   * counts it down itself — focus/app-active-gated, snapping on regaining
   * view, the `ErrorState` pattern — and folds "still waiting" into the
   * retry's disabled state, so the retry re-enables at expiry with no
   * parent re-render. (A render-time `disabled={Date.now() < until}`
   * boolean instead froze the retry disabled until something unrelated
   * re-rendered the screen.) While the wait runs the notice also SHOWS it
   * (a "Wait 30s to retry" suffix beside the sentence) and spells it into
   * the retry's accessible name — the wait was previously invisible,
   * driving only the disabled state.
   */
  disabledUntil?: number;
  /**
   * Opt out of the assertive `alert` role (and the native transition
   * announcement below) for notices a `FreshnessNote` flip already
   * announces politely in the same commit — the frozen-window failure
   * notices. On web the role is an implicit assertive live region, so
   * mounting one beside the flip spoke the same failure twice; the text
   * stays an accessible stop either way. Keep the default `true` for
   * notices with no such flip behind them.
   */
  alert?: boolean;
  /**
   * Announce the mount label once, on native, as well as later transitions.
   * For the production shape — every caller conditionally mounts this
   * notice inside its failure ternary, so a failed refresh over retained
   * data is a FRESH mount already present, never an absent→present flip on
   * a live instance — the default mount-seeded ref can never speak, and a
   * screen-reader user reading the retained data heard nothing when the
   * refresh behind it failed. Seeding the ref empty makes the mount label
   * itself the transition (the `ErrorState` `announceOnMount` precedent),
   * still gated on tab focused + app active: a mount while blurred speaks
   * once on return, not over the focused tab. Opt-in because a notice
   * already present at a screen's first mount is not a transition — pass
   * it only where the mount IS the failure arriving (retained-data
   * refresh failures with no `FreshnessNote` flip behind them; never
   * beside `alert={false}`, which opts out of both announcements). Web is
   * unaffected either way, like `ErrorState`: the `alert` role there is
   * the live region.
   */
  announceOnMount?: boolean;
}) {
  const theme = useTheme();
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  const label = partialNoticeLabel(failedCount, noun, phrase);
  const presentLabel = failedCount > 0 ? label : null;
  // Native announcement (`ErrorState` precedent): the `alert` role never
  // announces on native, so announce the absent→present / changed label
  // transition instead. Seeded with the mount label (an already-present
  // notice is not a transition) unless `announceOnMount` seeds it empty —
  // the conditionally-mounted retained-refresh shape, where the mount
  // label IS the transition and the seeded ref otherwise silences it
  // forever. Gated on the tab focused + app active WITHOUT advancing the
  // ref while inactive — so a change (or a blurred mount) made blurred
  // announces exactly once, on the focused tab, on return. Web keeps the
  // assertive role; `alert={false}` opts out on both (the FreshnessNote
  // flip carries those). Hooks sit above the early return so the ref
  // tracks presence across mounts of the notice itself.
  const prevLabelRef = React.useRef<string | null>(announceOnMount ? null : presentLabel);
  React.useEffect(() => {
    if (!alert || Platform.OS === 'web') return;
    if (!tabFocused || !appActive) return;
    const prev = prevLabelRef.current;
    prevLabelRef.current = presentLabel;
    if (presentLabel !== null && prev !== presentLabel) announce(presentLabel);
  }, [alert, presentLabel, tabFocused, appActive]);
  // The `disabledUntil` countdown (the `ErrorState` Retry-After pattern):
  // seeded from the deadline's remaining wait, ticked only while this tab
  // is focused and the app active at the label's own cadence (1s under a
  // minute, the next minute boundary above), and snapped back onto the
  // deadline on regaining view via the render-phase latch below — while
  // blurred no timer runs, so the displayed wait would otherwise be stale
  // by however long the screen was hidden. Hooks sit above the early
  // return, like the announcement ref, so the wait keeps tracking the
  // deadline across this notice's own absent periods.
  const countdownActive = tabFocused && appActive;
  const remainingWaitSeconds = React.useCallback(
    () =>
      disabledUntil === undefined ? 0 : Math.max(0, Math.ceil((disabledUntil - Date.now()) / 1000)),
    [disabledUntil]
  );
  const [waitSeconds, setWaitSeconds] = React.useState(() =>
    disabledUntil === undefined ? 0 : Math.max(0, Math.ceil((disabledUntil - Date.now()) / 1000))
  );
  const [prevCountdownActive, setPrevCountdownActive] = React.useState(countdownActive);
  const [prevDisabledUntil, setPrevDisabledUntil] = React.useState(disabledUntil);
  if (countdownActive !== prevCountdownActive || disabledUntil !== prevDisabledUntil) {
    setPrevCountdownActive(countdownActive);
    setPrevDisabledUntil(disabledUntil);
    if (countdownActive) {
      setWaitSeconds(remainingWaitSeconds());
    }
  }
  const waiting = waitSeconds > 0;
  React.useEffect(() => {
    if (!waiting || disabledUntil === undefined || !countdownActive) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = disabledUntil - Date.now();
      if (remaining <= 0) {
        setWaitSeconds(0);
        return;
      }
      // Adaptive cadence, label-driven like `ErrorState`'s: the wait is
      // second-precise under a minute and minute-precise above it, so
      // above 60s sleep straight to the next minute boundary instead of
      // waking every second.
      const delay =
        remaining > 60_000 ? remaining - (Math.ceil(remaining / 60_000) - 1) * 60_000 : 1000;
      timer = setTimeout(() => {
        setWaitSeconds(Math.max(0, Math.ceil((disabledUntil - Date.now()) / 1000)));
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
    // `waiting` (the boolean, not `waitSeconds`) so the timer reschedules
    // itself per wake instead of being recreated on every tick.
  }, [disabledUntil, countdownActive, waiting]);
  if (failedCount <= 0) return null;

  const baseRetryName = retryAccessibilityLabel ?? `${label} — Retry`;
  // The spelled wait joins the retry's accessible NAME while a
  // `disabledUntil` wait runs (the `ErrorState` pattern: its compact
  // "58s" is named "Try again in 58 seconds"), so a screen-reader user
  // lands on a disabled Retry that says why and for how long instead of a
  // bare disabled "Retry". Name changes do not announce, so the per-tick
  // rename speaks nothing; the announced `label` above stays static for
  // the same reason — a wait folded into it would re-trip the transition
  // announcement on every tick.
  const retryName = waiting
    ? `${baseRetryName} — try again in ${formatWaitDurationSpelled(waitSeconds * 1000)}`
    : baseRetryName;
  const retryDisabled = busy || paused || disabled || waitSeconds > 0;
  // The visible wait, compact like `ErrorState`'s button countdown
  // ("Wait 30s to retry" / "Wait 2m to retry"). It renders as a sibling
  // OUTSIDE the alert-labelled view: inside the live region a
  // second-by-second remainder would re-announce assertively on web (and
  // the region's label must stay the static failure sentence), while
  // outside it sighted users finally see the wait the disabled Retry is
  // honouring — previously `waitSeconds` drove only the disabled state,
  // invisible. `tabular`: the figure changes every second under a minute
  // and must not jitter the row's width as its digits change.
  const waitSuffix = waiting
    ? waitSeconds < 60
      ? `Wait ${waitSeconds}s to retry`
      : `Wait ${formatWaitDuration(waitSeconds * 1000)} to retry`
    : null;

  return (
    <View style={[styles.noticeRow, { gap: theme.spacing.sm }, style]}>
      <View accessible accessibilityRole={alert ? 'alert' : undefined} accessibilityLabel={label}>
        <Text variant="caption" tone="warning" style={styles.noticeText}>
          {label}
        </Text>
      </View>
      {waitSuffix ? (
        <Text variant="caption" tone="secondary" tabular style={styles.noticeText}>
          {waitSuffix}
        </Text>
      ) : null}
      {onRetry ? (
        <InlineLink
          label="Retry"
          accessibilityLabel={retryName}
          disabled={retryDisabled}
          onPress={onRetry}
        />
      ) : null}
    </View>
  );
}

/* -------------------------------------------------------------- notice -- */

/**
 * A quiet, non-blocking statement about the data around it: a list that is only
 * part of the account, a setting that reaches further than it looks, an
 * irreversible consequence stated before a confirm.
 *
 * Distinct from the three states it sits beside — `EmptyState` (nothing to
 * show), `ErrorState` (a read failed), `PartialNotice` (one line, with a retry)
 * — because a notice carries a sentence of consequence, so it is a title plus a
 * body. It is never a dialog: §6.9's "never a modal" applies to this whole
 * family.
 *
 * Lifted out of the keys and BYOK screens, which each carried a byte-identical
 * private copy of it. The guardrails screen needed the same box for its paged
 * list, and a third copy is how one design becomes three.
 */
export function Notice({
  tone,
  title,
  body,
  level = 'base',
  alert = false,
  announceOnMount = false,
  compact = false,
  style,
}: {
  tone: 'warning' | 'info' | 'danger';
  title: string;
  body: string;
  /**
   * Surface treatment. `sunken` is the wells-and-quiet variant the Usage
   * screen carried as a private copy; it lives here now so there is exactly
   * one `Notice` in the app.
   */
  level?: SurfaceLevel;
  /** Announces as an alert and takes a tone-coloured border. */
  alert?: boolean;
  /**
   * Announce the mount text once, on native, as well as later changes —
   * for an alert notice conditionally mounted mid-session (its appearance
   * IS the transition, e.g. a retained-data failure surfacing), where the
   * default mount-seeded ref would silence it forever (the
   * `PartialNotice`/`ErrorState` precedent). Still gated on tab focused +
   * app active, so a blurred mount speaks once on return. Only meaningful
   * with `alert` (the announcement is the alert's native channel); web is
   * unaffected, the `alert` role being the live region there.
   */
  announceOnMount?: boolean;
  /** Tight inline form: smaller padding for a notice inside flowed content. */
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const color =
    tone === 'warning'
      ? theme.colors.warning
      : tone === 'danger'
        ? theme.colors.danger
        : theme.colors.info;
  const icon: IconName = tone === 'info' ? 'info' : 'warning';
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  // Native announcement (`ErrorState`/`PartialNotice` precedent): the
  // `alert` role is inert on native, so an alert notice whose text
  // *changes* while mounted announces the new text. Seeded with the mount
  // text — a notice present at mount is not a transition (its text is an
  // ordinary accessible stop) — unless `announceOnMount` seeds it empty
  // for a notice conditionally mounted mid-session, whose mount text IS
  // the transition — and gated on focused + active without advancing the
  // ref while inactive, so the change (or blurred mount) speaks once on
  // the focused tab. Web keeps the assertive region.
  const alertText = `${title} ${body}`;
  const prevAlertTextRef = React.useRef<string | null>(announceOnMount ? null : alertText);
  React.useEffect(() => {
    if (!alert || Platform.OS === 'web') return;
    if (!tabFocused || !appActive) return;
    const prev = prevAlertTextRef.current;
    prevAlertTextRef.current = alertText;
    if (prev !== alertText) announce(alertText);
  }, [alert, alertText, tabFocused, appActive]);

  return (
    <Surface
      level={level}
      padding={compact ? theme.spacing.sm : theme.spacing.md}
      accessible={alert || undefined}
      accessibilityRole={alert ? 'alert' : undefined}
      style={[
        { gap: theme.spacing.xs },
        alert ? { borderWidth: theme.hairline, borderColor: color } : null,
        style,
      ]}
    >
      <View style={styles.noticeHeader}>
        <Icon name={icon} size={16} color={color} />
        <Text variant="captionStrong" style={{ color, flexShrink: 1 }}>
          {title}
        </Text>
      </View>
      <Text variant="caption" tone="secondary">
        {body}
      </Text>
    </Surface>
  );
}

/* --------------------------------------------------------------- empty -- */

export function EmptyState({
  title,
  body,
  action,
  icon,
  compact = false,
  style,
  titleRef,
}: {
  title: string;
  body?: string;
  action?: React.ReactNode;
  /**
   * Ref forwarded to the title `Text` (the `header`-role element), so a
   * screen can move accessibility focus to this state's heading — e.g.
   * when an empty result replaces content the user was reading, focus
   * should land on what went away rather than staying on the control
   * that filtered it to zero. The `SectionHeader` `titleRef` precedent;
   * purely additive (`Text` is `forwardRef<RNText>`).
   */
  titleRef?: React.Ref<React.ComponentRef<typeof Text>>;
  /**
   * §6.9's empty row names a 28 px icon as part of the composition. Optional,
   * because §6.9 also has a filtered-to-zero row that explicitly has *no*
   * icon, and forcing one on that would be inventing a difference the spec
   * says must not exist.
   */
  icon?: IconName;
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.centered,
        { paddingVertical: compact ? theme.spacing.lg : theme.spacing.huge },
        style,
      ]}
    >
      {icon ? (
        compact ? (
          // The compact form's anchor: the glyph in a sunken disc, so the
          // state reads as a deliberate panel inside a section rather than
          // loose text between the SectionHeader above and the content below.
          <View
            style={{
              width: STATE_ICON_SIZE * 2,
              height: STATE_ICON_SIZE * 2,
              borderRadius: theme.radius.pill,
              backgroundColor: theme.colors.surfaceSunken,
              // Sunken vs surface is ~1.05:1 in both themes, so the
              // borderless disc edge is invisible; every other sunken
              // well pairs `borderStrong` with its fill.
              borderWidth: theme.hairline,
              borderColor: theme.colors.borderStrong,
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: theme.spacing.md,
            }}
          >
            <Icon name={icon} size={STATE_ICON_SIZE} tone="tertiary" />
          </View>
        ) : (
          <View style={{ marginBottom: theme.spacing.md }}>
            {/* 28px is the spec'd size, not the Icon default — the empty state is
                one of the two places in the app where the glyph is a structural
                part of the composition rather than decoration on a control. */}
            <Icon name={icon} size={STATE_ICON_SIZE} tone="tertiary" />
          </View>
        )
      ) : null}
      {/* A heading in both forms: the non-compact title is the screen's
          heading for this state, and gating the role on `compact` left
          heading navigation with nothing to land on here. The compact cap
          is 3 lines, not 2: at ~1.6–2x Dynamic Type the 18pt headline fits
          only ~14 chars/line in a phone-width panel, so long
          trimmed-window titles ("Current period to date shows latency")
          ellipsised their object on line two — the heading a low-vision
          user orients by, truncated. Short titles are unaffected. */}
      <Text
        ref={titleRef}
        variant={compact ? 'headline' : 'title3'}
        tone="primary"
        center
        numberOfLines={compact ? 3 : undefined}
        accessibilityRole="header"
      >
        {title}
      </Text>
      {body ? (
        <Text
          variant={compact ? 'caption' : 'callout'}
          tone="secondary"
          center
          style={{ marginTop: theme.spacing.sm, maxWidth: 320 }}
        >
          {body}
        </Text>
      ) : null}
      {action ? (
        <View style={{ marginTop: compact ? theme.spacing.md : theme.spacing.xl }}>{action}</View>
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------------- error -- */

// The compact wait label (`formatWaitDuration`: "45 seconds", "2m", "1h
// 30m") and its spoken form (`formatWaitDurationSpelled`: "58 seconds",
// "1 hour 5 minutes" — a screen reader reads "58s" as "fifty-eight ess"
// and the zero-padded minutes verbatim) are imported from
// `lib/format/dates` — the one hoisted copy Connect's retry-after hint
// shares — rather than local duplicates here. The visual labels keep the
// compact form; only accessible names/prose spell the wait out.

/**
 * The tappable destination behind a URL-bearing remedy. The remedy text
 * itself stays prose (it reads as a sentence); this is the control that
 * makes the URL in it one tap instead of a hand transcription.
 *
 * The error's own carried `remedyUrl` wins: the tier-aware rebuild
 * (`withUnauthorizedTierRemedy`) names the page the stored credential's
 * tier actually uses, where the kind alone cannot. An explicit `null`
 * (the tier-blind 401, whose remedy names two pages) — or an
 * unauthenticated error — suppresses the link entirely rather than
 * guessing a page; only an error that carries neither falls back to the
 * kind-derived destinations below.
 */
function remedyLinkFor(error: ApiError): { url: string; label: string } | null {
  // The unauthenticated guard comes first, above the carried-`remedyUrl`
  // return: an explicit string URL must never render for a key-less
  // request, whatever a (mis)built error carries — that is this
  // function's own contract above.
  if (error.authenticated === false || error.remedyUrl === null) return null;
  if (typeof error.remedyUrl === 'string') {
    return { url: error.remedyUrl, label: error.remedyUrl.replace(/^https:\/\//, '') };
  }
  switch (error.kind) {
    case 'forbidden_management_key':
      return { url: MANAGEMENT_KEYS_URL, label: 'openrouter.ai/settings/management-keys' };
    case 'insufficient_credits':
      return { url: CREDITS_URL, label: 'openrouter.ai/settings/credits' };
    case 'unauthorized':
      return { url: KEYS_URL, label: 'openrouter.ai/settings/keys' };
    default:
      return null;
  }
}

/**
 * Renders an `ApiError` honestly: the message we wrote (never a raw response
 * body), the remedy, and a retry only when retrying could plausibly work.
 *
 * §6.9's first-load error row is "`danger` icon + `title3` + `callout` naming
 * the **actual cause** + one filled retry", so this carries an icon (a state
 * is never signalled by colour alone, §6.3) and exactly one **filled** retry —
 * a secondary button there reads as "there is something better to do", and
 * there is not.
 *
 * Two honesties this primitive owns so no caller can forget them:
 *
 *   - **`Retry-After` is obeyed, visibly.** When the error carries
 *     `retryAfterMs` (the client only surfaces values beyond the few seconds
 *     it will sit through itself), the remedy names that wait and "Try again"
 *     is disabled with a live countdown until it elapses — never an enabled
 *     immediate retry under a long-wait remedy. The countdown measures the
 *     wait *remaining* against the deadline carried on the error
 *     (`retryAfterUntil`, via the shared `useRetryDeadlineNow` ticker), so remounting this
 *     state part-way through the wait counts down what is actually left
 *     instead of restarting the full wait. The tick is gated on the tab
 *     being focused and the app active (the `SkeletonPulse`/`RefreshLine`
 *     precedent — native tabs keep every screen mounted, so an ungated
 *     interval re-rendered invisible subtrees all session), scheduled at
 *     the next label change (1s under a minute, the next minute boundary
 *     above), and run whenever the wait prose renders — including when no
 *     retry button does (no `onRetry`, or a non-retryable error), where
 *     gating the tick on the button froze the prose on its mount value
 *     forever, claiming a wait long after it had elapsed.
 *   - **URL remedies are tappable.** An error carrying a `remedyUrl` (its
 *     tier-aware rebuild names the right page) renders an opener row for
 *     it — or the caller's `remedyAction`, which wins — because dead URL
 *     prose on a phone is a transcription task. No `remedyUrl` renders
 *     nothing: the tier-blind 401 names two pages and neither is guessed.
 */
export function ErrorState({
  error,
  onRetry,
  busy = false,
  paused = false,
  compact = false,
  fill = false,
  style,
  remedyAction,
  align = 'center',
  announceOnMount = false,
  retryAccessibilityLabel: retryAccessibilityLabelProp,
}: {
  error: ApiError;
  onRetry?: () => void;
  /**
   * Caller-supplied action for a URL remedy (e.g. routing
   * `forbidden_management_key` to `ManagementGate`). Replaces the built-in
   * opener row this state otherwise derives from the error kind.
   */
  remedyAction?: React.ReactNode;
  /**
   * Announce the mount message once, on native. For a state that *replaces*
   * content mid-session (a detail read failing after the user navigated in),
   * the mount message is itself the transition a screen-reader user needs
   * spoken, so the announce ref is seeded empty and the first
   * focused/active effect run speaks it exactly once — gated like every
   * other announcement here, so a mount while blurred speaks on return,
   * not over the focused tab. Default `false`: an error already on screen
   * at mount is not a transition and stays silent (every existing caller).
   * Web is unaffected either way — the `alert` block is the live region
   * there, and the native-only path below is what this seeds.
   */
  announceOnMount?: boolean;
  /**
   * Caller-supplied accessible name for the retry button when several
   * ErrorStates coexist (e.g. per-workspace cap reads on the Workspaces
   * screen), ignored while a Retry-After countdown is running because the
   * countdown's spelled name (below) describes the actual wait.
   */
  retryAccessibilityLabel?: string;
  /**
   * The retry is in flight. Renders the button's loading state (spinner +
   * disabled + `busy` announced) so a tap on "Try again" is visibly
   * acknowledged instead of leaving a live button over a paused read.
   */
  busy?: boolean;
  /**
   * The retry's read is *paused* — TanStack `fetchStatus === 'paused'`
   * (offline) — so `onRetry` would no-op until reconnect. Renders the
   * button disabled *without* the spinner: a perpetual spinner over a
   * paused read misreads as "working", where disabled says "cannot run
   * right now". Callers pass `paused={fetchStatus === 'paused'}` rather
   * than hardcoding `busy={false}` on their offline branches.
   */
  paused?: boolean;
  compact?: boolean;
  /** Grow to fill the parent. Off by default, so nesting works. */
  fill?: boolean;
  /**
   * `center` (default) is the full-screen error composition. `start` is
   * the inline/in-card form: container, alert block, headline/remedy
   * texts and retry all lead-align, horizontal padding drops to 0 and a
   * compact start state takes no vertical padding — the surrounding
   * card/section owns the inset, so a centred block (or a container-only
   * override that cannot un-centre the inner alert block) read as
   * misaligned inside it.
   */
  align?: 'center' | 'start';
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  const countdownActive = tabFocused && appActive;
  const retryMs = error.retryAfterMs;
  const retryUntil = error.retryAfterUntil;
  const startAligned = align === 'start';
  // The countdown reads the shared per-deadline ticker (`useRetryDeadlineNow`):
  // one adaptive wake chain per `retryUntil` for every consumer on screen,
  // gated on tab focused + app active and snapping onto the deadline on
  // regaining view — no private per-instance timer here. Derived from the
  // deadline every render, so a new error carrying a new deadline (or none)
  // re-seeds the wait immediately, and a deadline already part-elapsed at
  // mount counts down only what is left.
  const deadlineNow = useRetryDeadlineNow(retryUntil);
  const waitSeconds =
    retryUntil === undefined ? 0 : Math.max(0, Math.ceil((retryUntil - deadlineNow) / 1000));
  // The remedy opener failed to hand its URL to a browser (no handler, a
  // restricted work profile, …). The opener *announces* that, but
  // a sighted user who tapped a dead row got no visible explanation — the
  // announcement half alone left the failure invisible. This flag renders
  // the same sentence as visible text under the row (the connect
  // capture-footer / keys reveal-caveat house pattern: announce plus
  // on-screen words). Reset when the error/remedy changes (the
  // render-phase latch below, keyed by the remedy URL primitive).
  const [remedyOpenFailed, setRemedyOpenFailed] = React.useState(false);
  // Liveness for the remedy opener's async continuation (the
  // `MoneyDisplay` press-epoch pattern): the epoch is bumped whenever the
  // remedy key changes (effect below) and on unmount, and a press captures
  // it — a continuation settling after the error was replaced in this same
  // instance must neither resurrect the "couldn't open" text under the new
  // error (naming the new destination for the old tap) nor announce the old
  // destination over the new screen. The render-phase reset above cannot
  // stop a post-change `setState`, so the continuation gates itself —
  // including its announcement, which is why this uses `openExternal` +
  // a gated `announce` rather than `openExternalOrSay` (which announces
  // internally before returning). The in-flight ref drops a second tap
  // while the first `openURL` is still settling instead of firing a
  // second browser hand-off.
  const remedyEpochRef = React.useRef(0);
  const remedyInFlightRef = React.useRef(false);
  // Native announcement, mirroring TextField's error transition: the
  // `alert` role never enters the native accessibility tree (its block is
  // not `accessible`, so its retry stays independently focusable), so on
  // native the *change* of message is announced instead. Seeded with the
  // mount message — an error already on screen at mount is not a
  // transition — unless `announceOnMount` seeds it empty, making the mount
  // message itself announce exactly once on the first focused/active run
  // below. Skipped on web, where the role is a live region (the one web
  // exception is the busy-ended identical repeat, below).
  //
  // Gated on the tab being focused and the app active, WITHOUT advancing
  // the refs while inactive: NativeTabs keeps every tab mounted, so an
  // ungated effect spoke a blurred tab's new error over the focused one
  // (and, the refs already advanced, stayed silent on return). Returning
  // early here leaves the refs at their last-seen values, so regaining
  // focus re-runs this effect (it is in the deps) and announces exactly
  // that one change, once, on the focused tab only. The wait needs no
  // such deferral here: it is derived above from the shared ticker, which
  // snaps onto the deadline when its subscriber comes active again.
  const prevMessageRef = React.useRef<string | null>(announceOnMount ? null : error.message);
  const prevRemedyRef = React.useRef(error.remedy);
  const prevBusyRef = React.useRef(busy);
  // The headline/remedy as they stood *before* the in-flight retry started
  // (captured from the prev refs at the busy rising edge, below): the web
  // busy-ended announcement must compare against this, not against the
  // previous render — a remedy swapped in at or while busy flipping reads
  // as "changed" on that render (consuming a per-render compare) and would
  // then look unchanged when busy falls, double-speaking the alert block
  // that already mutated when the change landed.
  const busyStartRef = React.useRef<{ message: string | null; remedy: string | undefined } | null>(
    busy ? { message: error.message, remedy: error.remedy } : null
  );
  React.useEffect(() => {
    if (!countdownActive) return;
    const messageChanged = prevMessageRef.current !== error.message;
    const remedyChanged = prevRemedyRef.current !== error.remedy;
    // Busy rising (capture BEFORE the prev refs advance below): the texts
    // as they stood before this render — if this same render also changed
    // them, the alert block mutates now and speaks, so the busy-ended
    // compare must still see the pre-change texts.
    if (!prevBusyRef.current && busy) {
      busyStartRef.current = { message: prevMessageRef.current, remedy: prevRemedyRef.current };
    }
    if (remedyChanged) prevRemedyRef.current = error.remedy;
    if (messageChanged) {
      prevMessageRef.current = error.message;
      // A new message is a new failure (e.g. a retry that failed again).
      // Its wait needs no restart here: `waitSeconds` is derived above
      // from the deadline the new error carries — still the remaining
      // wait, never a fresh full restart of a wait part of which has
      // already elapsed.
    }
    // A retry that fails again with the *same* message is still a new
    // failure, but the message compare above cannot see it — the busy
    // true→false edge can: the read that was in flight has settled back
    // onto an error that is still present, so re-announce it instead of
    // leaving the failed retry silent. One announcement either way: a
    // changed message ending a busy read announces once, not twice.
    const busyEnded = prevBusyRef.current && !busy;
    prevBusyRef.current = busy;
    if (Platform.OS === 'web') {
      // Web: a changed message/remedy already speaks through the assertive
      // alert block's DOM mutation. But a retry that settles back onto the
      // *identical* headline + remedy it started from mutates nothing
      // there, so nothing speaks — announce that case (busy ended, texts
      // unchanged since the retry began) through the polite region
      // instead of leaving the repeated failure silent. A remedy-only
      // change is the alert block's to speak.
      const start = busyStartRef.current;
      if (busyEnded && start && start.message === error.message && start.remedy === error.remedy)
        announce(error.message);
    } else if (messageChanged || busyEnded) {
      announce(error.message);
    }
  }, [error, error.message, busy, countdownActive]);
  const waiting = waitSeconds > 0;
  // The wait's *presence* on the error (a server-named wait), keyed on
  // presence for the remedy suppression below — not on the derived
  // `waitLabel`, so the suppressed server wait-remedy cannot resurrect the
  // moment the countdown expires (see below). The tick itself lives in
  // the shared ticker above and runs whenever this state subscribes —
  // whenever the wait prose renders, including with no retry button (no
  // `onRetry`, e.g. sheet mutation errors, or a non-retryable error
  // carrying a wait), so the prose can never freeze on its mount value
  // claiming a wait long after it elapsed.
  const hasServerWait = retryMs !== undefined || retryUntil !== undefined;
  // Derived from the *remaining* wait (`waitSeconds`), never the error's
  // original `retryAfterMs`: mounted part-way through, the prose must agree
  // with the button's countdown ("Wait about 1m…" beside "Try again in 1m"), and at zero both statements retire together instead of the
  // prose freezing on the full original wait above an enabled button. (An
  // error carrying `retryAfterMs` but no deadline has zero remaining, so
  // no wait is claimed at all.)
  const waitLabel = waiting
    ? `Wait about ${formatWaitDuration(waitSeconds * 1000)} before trying again.`
    : null;
  // A wait remedy is superseded by the real wait above, in both its forms:
  // the generic rate-limit "Wait a moment…" and the dynamic server-named
  // "Wait 1m before trying again." (`retryAfterWaitRemedy`) — either
  // would print the wait twice beside `waitLabel`. Any *specific* (non-wait)
  // remedy still renders beside it. Suppression is keyed on the *presence*
  // of a server wait, not on `waitLabel`: keying it on the (derived) label
  // would resurrect the "Wait 1m…" remedy the moment the countdown
  // expired and `waitLabel` suppressed itself, printing the wait above the
  // now-enabled button. (`hasServerWait` itself is derived above.)
  const remedyLink = remedyLinkFor(error);
  // The prose remedy as shown beside the built-in link row: with a link
  // row rendering, `displayRemedy` strips the destination the row already
  // names (the link row — and, on failure, the "couldn't open" text —
  // still name it). Only applied where that row actually renders (not a
  // caller `remedyAction`), so no destination is ever dropped without its
  // link row; announcement/busy refs above stay keyed on the stored
  // `error.remedy` identity.
  const shownRemedy = remedyLink && !remedyAction ? displayRemedy(error) : error.remedy;
  const showRemedy =
    shownRemedy !== undefined && !(hasServerWait && shownRemedy.startsWith('Wait '));
  // A new error (or a new remedy destination) retires a previous opener
  // failure: the visible "couldn't open" text names the *old* URL and
  // would linger over a different remedy. Render-phase adjustment (the
  // latch pattern), keyed on primitives — the
  // remedy URL plus the message — not the `remedyLink` object:
  // `remedyLinkFor` returns a fresh object per render, so an object-keyed
  // reset would fire the render after the flag was set and the failure
  // text would never survive a paint.
  const remedyFailureKey = `${remedyLink?.url ?? ''}\n${error.message}`;
  const [prevRemedyFailureKey, setPrevRemedyFailureKey] = React.useState(remedyFailureKey);
  if (remedyFailureKey !== prevRemedyFailureKey) {
    setPrevRemedyFailureKey(remedyFailureKey);
    setRemedyOpenFailed(false);
  }
  // Retire any in-flight opener continuation with the key change (its
  // cleanup half also covers unmount): bump the epoch so the late
  // settlement is dropped whole — no text, no announcement — and free the
  // in-flight latch for the new remedy's row. A stale continuation must
  // not free the latch itself (a newer press may own it by then), so it
  // returns on the epoch mismatch before touching it.
  React.useEffect(() => {
    remedyEpochRef.current += 1;
    remedyInFlightRef.current = false;
    return () => {
      remedyEpochRef.current += 1;
    };
  }, [remedyFailureKey]);
  const retryLabel =
    waitSeconds > 0
      ? waitSeconds < 60
        ? `Try again in ${waitSeconds}s`
        : `Try again in ${formatWaitDuration(waitSeconds * 1000)}`
      : 'Try again';
  // Spelled accessible name for the compact visual countdown ("58s" reads
  // as "fifty-eight ess"; "1h 05m" zero-pads) — the visible label above is
  // unchanged deliberate alignment, only what assistive tech speaks differs.
  const retryAccessibilityLabel =
    waitSeconds > 0
      ? `Try again in ${formatWaitDurationSpelled(waitSeconds * 1000)}`
      : retryAccessibilityLabelProp;
  return (
    <View
      style={[
        styles.centered,
        fill ? styles.fill : null,
        startAligned
          ? {
              alignItems: 'flex-start',
              justifyContent: 'flex-start',
              paddingHorizontal: 0,
              paddingVertical: compact ? 0 : theme.spacing.huge,
            }
          : { paddingVertical: compact ? theme.spacing.xl : theme.spacing.huge },
        style,
      ]}
    >
      <View style={{ marginBottom: theme.spacing.md }}>
        <Icon name="warning" size={STATE_ICON_SIZE} tone="danger" />
      </View>
      {/* Primary tone, never danger: the icon and the `alert` role carry the
          severity. A whole server message set in danger red reads as alarm
          rather than information, and on long messages it becomes a large
          red headline shouting over the remedy under it. */}
      {/* The `alert` role sits only on this static headline/remedy block —
          the web live region — and NOT on the whole container: the wait
          prose and the retry button below tick every second for the final
          minute of a wait, and a live region wrapping them re-announced
          assertively on every tick ("Try again in 58s… 57s…"), narrating a
          countdown that should speak once. Restructuring (tickers as
          siblings outside the region) beats a nested aria-live=off, whose
          descendant-override support is inconsistent. On native the role
          is inert (the block is not an accessible stop, so the retry
          stays independently focusable) and the announce-on-change effect
          above carries the announcement instead. The headline itself also
          carries the `header` role, so on a screen this state replaces,
          heading navigation lands on what went wrong instead of past it. */}
      <View
        accessibilityRole="alert"
        style={
          startAligned
            ? { alignSelf: 'flex-start', alignItems: 'flex-start' }
            : { alignSelf: 'stretch', alignItems: 'center' }
        }
      >
        <Text
          variant={compact ? 'headline' : 'title3'}
          center={!startAligned}
          tone="primary"
          accessibilityRole="header"
        >
          {error.message}
        </Text>
        {showRemedy ? (
          <Text
            variant="callout"
            tone="secondary"
            center={!startAligned}
            style={{ marginTop: theme.spacing.sm, maxWidth: 340 }}
          >
            {shownRemedy}
          </Text>
        ) : null}
      </View>
      {waitLabel ? (
        <Text
          variant="callout"
          tone="secondary"
          center={!startAligned}
          accessibilityLabel={`Wait about ${formatWaitDurationSpelled(waitSeconds * 1000)} before trying again.`}
          style={{ marginTop: showRemedy ? theme.spacing.xs : theme.spacing.sm, maxWidth: 340 }}
        >
          {waitLabel}
        </Text>
      ) : null}
      {remedyAction ??
        (remedyLink ? (
          <>
            <InlineLink
              role="link"
              variant="row"
              label={remedyLink.label}
              onPress={() => {
                if (remedyInFlightRef.current) return;
                remedyInFlightRef.current = true;
                const pressEpoch = remedyEpochRef.current;
                const { url, label } = remedyLink;
                void (async () => {
                  const ok = await openExternal(url);
                  // Stale (error replaced / unmounted while `openURL`
                  // settled): drop the settlement whole — neither the
                  // failure text nor its announcement may land on the new
                  // error/screen, and the in-flight latch may already be
                  // owned by a newer press.
                  if (remedyEpochRef.current !== pressEpoch) return;
                  remedyInFlightRef.current = false;
                  if (!ok) {
                    announce(`Couldn't open that page — go to ${label} yourself.`);
                    setRemedyOpenFailed(true);
                  } else {
                    setRemedyOpenFailed(false);
                  }
                })();
              }}
              accessibilityHint="Opens openrouter.ai in your browser"
              style={{ marginTop: theme.spacing.md }}
            />
            {remedyOpenFailed ? (
              <Text
                variant="callout"
                tone="secondary"
                center={!startAligned}
                style={{ marginTop: theme.spacing.sm, maxWidth: 340 }}
              >
                {`Couldn't open that page — go to ${remedyLink.label} yourself.`}
              </Text>
            ) : null}
          </>
        ) : null)}
      {onRetry && error.retryable ? (
        <Button
          label={retryLabel}
          // Tabular figures while the countdown ticks: the label is a
          // shrink-wrapped button around a figure that changes every
          // second ("Try again in 58s" → "57s"), and the label's
          // proportional `bodyStrong` digits made the button breathe
          // wider/narrower each tick — the jitter the tabular flag exists
          // to prevent (Text.tsx's founding rule).
          labelTabular={waitSeconds > 0}
          accessibilityLabel={retryAccessibilityLabel}
          onPress={onRetry}
          // Paused wins over busy for the spinner: a paused read is not
          // working, so even a caller that passes both flags must not get
          // a perpetual spinner over it. This only hardens callers that
          // pass `paused` at all — a caller still folding paused into
          // `busy` alone (with `paused` unset) keeps its spinner, which is
          // why callers must split the two props.
          loading={busy && !paused}
          disabled={waitSeconds > 0 || paused}
          style={{
            marginTop: theme.spacing.xl,
            ...(startAligned ? { alignSelf: 'flex-start' as const } : null),
          }}
        />
      ) : null}
    </View>
  );
}

/* ------------------------------------------------------------ no-key -- */

/**
 * The one pair of credential headlines, beside the component that renders
 * them. The same credential fact — no key at all, or a key OpenRouter no
 * longer accepts — must not change its wording or alarm level with the tab:
 * every screen passes one of these two strings as `NoKeyState`'s `headline`
 * (disconnected = calm, invalid = calm `NoKeyState` too, never a danger
 * `ErrorState`), so the copy lives in exactly one place.
 */
export const NO_KEY_HEADLINES = {
  disconnected: 'No account connected',
  invalid: 'That key was rejected',
} as const;

/**
 * The one "no key connected" state, identical on every tab.
 *
 * The launch screen, Usage, Keys and Settings each drew this state a
 * different way — centred block with a full-width button, a loose
 * `EmptyState`, a left-aligned gate card with two stacked buttons, an
 * account card — for one concept the user meets everywhere. This replaces
 * all four shapes with the same left-aligned bordered card: a glyph disc,
 * a headline, one line of copy, **one** primary action and at most one
 * secondary. Callers pass the actions as nodes (usually `Button`s), so
 * destinations stay with the screen that owns them; the shape does not
 * move between tabs.
 */
export function NoKeyState({
  icon = 'key',
  headline,
  copy,
  primaryAction,
  secondaryAction,
  style,
}: {
  icon?: IconName;
  headline: string;
  /**
   * A plain string renders as the callout copy. A node renders as given —
   * the combined `ManagementGate` uses this to list each missing
   * capability's title/body as its own text rather than one concatenated
   * paragraph (a `View` inside the callout `Text` would not be valid, so
   * the node replaces that `Text` instead of nesting within it).
   */
  copy?: React.ReactNode;
  primaryAction: React.ReactNode;
  secondaryAction?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  return (
    <Surface level="base" padding={theme.spacing.lg} style={style}>
      <View
        style={{
          width: STATE_ICON_SIZE * 2,
          height: STATE_ICON_SIZE * 2,
          borderRadius: theme.radius.pill,
          backgroundColor: theme.colors.surfaceSunken,
          // Sunken vs surface is ~1.05:1 in both themes, so the
          // borderless disc edge is invisible; every other sunken well
          // pairs `borderStrong` with its fill.
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Icon name={icon} size={STATE_ICON_SIZE} tone="tertiary" />
      </View>
      <Text variant="headline" accessibilityRole="header" style={{ marginTop: theme.spacing.md }}>
        {headline}
      </Text>
      {copy ? (
        typeof copy === 'string' ? (
          <Text variant="callout" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
            {copy}
          </Text>
        ) : (
          <View style={{ marginTop: theme.spacing.sm }}>{copy}</View>
        )
      ) : null}
      <View style={[styles.noKeyActions, { marginTop: theme.spacing.lg, gap: theme.spacing.sm }]}>
        {primaryAction}
        {secondaryAction}
      </View>
    </Surface>
  );
}

/* ---------------------------------------------------------- disclosure -- */

/**
 * The first `Text` descendant in a disclosure's subtree, with a ref
 * attached to capture its node for the expand focus move (below). Walks
 * element children through plain wrappers/fragments — a disclosure whose
 * first child is a `View` row wrapping the paragraph (Connect's "Why this
 * matters") must land on the text inside it, not on the wrapper: a plain
 * `View` is not an accessibility element on iOS, so focusing it was a
 * silent no-op (`Sheet`'s header lesson). Handles a top-level children
 * ARRAY (every multi-child JSX disclosure — Settings' legal/security/about
 * sections) by mapping it with the same shared capture flag: an array is
 * not a valid element, so the walk must enter it explicitly or the first
 * text is never found and the iOS focus move silently no-ops. Returns the
 * tree unchanged when no direct `Text` descendant exists (text produced
 * inside a child component is opaque to this walk) — the caller then
 * falls back to announcing the title rather than focusing a non-element.
 * An existing ref on the found element is chained, never replaced.
 */
function withFirstTextRef(
  children: React.ReactNode,
  capture: (node: unknown) => void
): React.ReactNode {
  let captured = false;
  const walk = (node: React.ReactNode): React.ReactNode => {
    if (Array.isArray(node)) {
      let changed = false;
      const mapped = React.Children.map(node, (child) => {
        const next = walk(child);
        if (next !== child) changed = true;
        return next;
      });
      return changed ? mapped : node;
    }
    if (!React.isValidElement(node)) return node;
    const type: unknown = node.type;
    if (type === Text || type === RNText) {
      if (captured) return node;
      captured = true;
      const element = node as React.ReactElement;
      const originalRef = (element as unknown as { ref?: unknown }).ref;
      return React.cloneElement(element, {
        ref: (instance: unknown) => {
          capture(instance);
          if (typeof originalRef === 'function')
            (originalRef as (instance: unknown) => void)(instance);
          else if (originalRef && typeof originalRef === 'object')
            (originalRef as { current: unknown }).current = instance;
        },
      } as never);
    }
    const childNodes = (node.props as { children?: React.ReactNode }).children;
    if (childNodes == null) return node;
    let changed = false;
    const mapped = React.Children.map(childNodes, (child) => {
      const next = walk(child);
      if (next !== child) changed = true;
      return next;
    });
    return changed ? React.cloneElement(node as React.ReactElement, undefined, mapped) : node;
  };
  return walk(children);
}

/**
 * A "Why this matters" expander: depth behind one quiet row, so a screen
 * can carry the full explanation without spending its first fold on prose.
 *
 * The row is a single 44pt stop whose `expanded` state is announced; the
 * chevron rotates rather than swapping glyphs. Children render only while
 * open — collapsed depth costs no layout and no screen-reader stops — and
 * expanding moves focus into the revealed content (see the focus effect
 * below), so the new text is where the user's attention already is rather
 * than below the fold past the next control. On web the state is also
 * mirrored as `aria-expanded`: RNW drops `accessibilityState`, so without
 * it the shipped button carries no expanded state in the DOM at all.
 */
export function Disclosure({
  title = 'Why this matters',
  children,
  style,
}: {
  title?: string;
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  // Mounts closed, always: a disclosure is depth behind one quiet row, and
  // an open-at-mount variant only ever served a test seam.
  const [open, setOpen] = React.useState(false);
  // `RowChevron` flips itself under RTL (inner scaleX), so in RTL the open
  // rotation is -90: rotating the already-mirrored (left-pointing) chevron
  // by +90 would land it pointing up instead of down.
  const openAngle = I18nManager.isRTL ? -90 : 90;
  const rotation = useSharedValue(0);
  // The `ToggleRow` guard (ToggleRow.tsx): the shared value is seeded at its
  // closed angle (mounts closed, above), so scheduling `withTiming` to that
  // same angle on mount — and on every theme-identity change, previously in
  // the deps — was a full-duration no-op animation per instance (eight
  // Settings disclosures warming blurred in one mount; all of them again on
  // a theme flip). Track the last target instead: first run and unchanged
  // targets settle directly, only an actual flip animates. Motion tokens
  // are read through a ref so `theme` stays out of the deps — a theme flip
  // repaints the tree and must not re-run this effect app-wide.
  const prevTargetRef = React.useRef<number | null>(null);
  const themeRef = React.useRef(theme);
  React.useEffect(() => {
    themeRef.current = theme;
  }, [theme]);
  React.useEffect(() => {
    const target = open ? openAngle : 0;
    if (prevTargetRef.current === target) return;
    const first = prevTargetRef.current === null;
    prevTargetRef.current = target;
    if (first || reduceMotion) {
      rotation.value = target;
      return;
    }
    rotation.value = withTiming(target, {
      duration: themeRef.current.motion.duration.fast,
    });
  }, [open, openAngle, reduceMotion, rotation]);
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));
  // Expanding inserts the content *below* the toggle with no scroll or focus
  // move, so at large type (or below the fold) pressing the toggle visibly
  // does nothing near the control and a keyboard/screen-reader user tabs
  // straight past the new text to the next control. On a closed→open
  // transition, move focus into the revealed content. Seeded with the
  // initial (closed) state so a mount never steals focus. The wrapper
  // stays deliberately not `accessible` (grouping it would swallow the
  // children's own stops), which makes it a focus *landing* on web only:
  // `tabIndex={-1}` + `focus()` scrolls it into view there. On native a
  // plain `View` is not an accessibility element, so `setAccessibilityFocus`
  // on the wrapper was a silent no-op on iOS — focus the first *text*
  // descendant instead (a real accessibility element; `withFirstTextRef`
  // above), and when the subtree has no direct `Text` to land on (text
  // rendered inside a child component — opaque to the walk), fall back to
  // announcing the title like Android does rather than silently keeping
  // focus on the toggle while the revealed text sits below the fold
  // unlanded-on. Android's `setAccessibilityFocus` is an empty stub, so it
  // always announces the disclosure title (`Sheet`'s Android parity
  // pattern).
  const contentRef = React.useRef<View>(null);
  const firstTextRef = React.useRef<unknown>(null);
  const captureFirstText = React.useCallback((node: unknown) => {
    firstTextRef.current = node;
  }, []);
  // eslint-disable-next-line react-hooks/refs -- the capture is only ever invoked by React as the cloned element's ref attachment after commit, never during render; `withFirstTextRef` itself reads no ref, it forwards the callback into `cloneElement`
  const contentChildren = open ? withFirstTextRef(children, captureFirstText) : children;
  const prevOpenRef = React.useRef(open);
  React.useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open || wasOpen) return;
    if (Platform.OS === 'web') {
      const node = contentRef.current;
      if (!node) return;
      const el = node as unknown as { focus?: () => void };
      el.focus?.();
      return;
    }
    if (Platform.OS === 'android') {
      announce(title);
      return;
    }
    const textNode = firstTextRef.current;
    if (textNode == null) {
      // No direct `Text` was captured — the revealed text is produced
      // inside a child component the walk cannot see through (Connect's
      // `Bullet` paragraphs), or there is no text at all. Announce the
      // title (the Android branch's parity move) instead of returning
      // silently: focus staying on the toggle with the new text below the
      // fold unlanded-on reads as "nothing happened" to a VoiceOver user.
      // Never focus the plain wrapper — that was the original silent no-op.
      announce(title);
      return;
    }
    try {
      const tag = findNodeHandle(textNode as never);
      const target = tag ?? textNode;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } catch {
      // No native handle for the captured text (a non-host element): the
      // expanded state + insertion order carry it — never focus the wrapper.
    }
  }, [open, title]);
  return (
    <View style={style}>
      <Pressable
        onPress={() => {
          // The primitive owns its haptic (the `ToggleRow` contract): a
          // disclosure tap is a selection change like any other.
          void haptics.selection();
          setOpen((value) => !value);
        }}
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: open }}
        {...(Platform.OS === 'web' ? ({ 'aria-expanded': open } as Record<string, unknown>) : null)}
        style={({
          pressed,
          hovered,
          focused,
        }: {
          pressed: boolean;
          hovered?: boolean;
          focused?: boolean;
        }) => [
          styles.disclosureRow,
          {
            minHeight: 44,
            gap: theme.spacing.sm,
            borderRadius: theme.radius.sm,
            // Pressed folds into the hover fill rather than dimming the
            // row's labels under an opacity (the `ListRow` treatment):
            // accent/tertiary ink on `surfacePressed` is pinned ≥4.5:1 in
            // the tokens, where an opacity dim over transparent was not.
            backgroundColor: pressed || hovered ? theme.colors.surfacePressed : 'transparent',
          },
          // Inset (`outlineOffset: -2`, the `ListRow`/`ToggleRow` rationale
          // in Controls.tsx): drawn inside the row box, so this full-width
          // row keeps a whole focus ring inside an overflow-hidden host
          // (a Section/card surface) instead of its side bars being
          // clipped to stray strokes — and the ring never spills past the
          // host edge. Harmless on non-clipping hosts.
          focused
            ? {
                outlineColor: theme.colors.accent,
                outlineWidth: 2,
                outlineOffset: -2,
                outlineStyle: 'solid' as const,
              }
            : null,
        ]}
      >
        {/* `flex: 1` pushes the chevron to the trailing edge now that the
            row stretches full-width (like `ListRow`): without it the glyph
            hugged the title and the row's hover/press fill ended where the
            words did, leaving the rest of the row's width dead. */}
        <Text variant="captionStrong" tone="secondary" style={[styles.noticeText, { flex: 1 }]}>
          {title}
        </Text>
        {/* The static-SVG `RowChevron`, not a `SymbolView` font glyph: no
            per-instance Android font load for an expander that renders by
            the dozen. It flips itself under RTL, so there is no outer
            scaleX wrapper here (keeping both would double-flip); the
            rotation sign compensates instead (see `openAngle` above). */}
        <Animated.View style={chevronStyle}>
          <RowChevron size={16} tone="tertiary" />
        </Animated.View>
      </Pressable>
      {open ? (
        <View
          ref={contentRef}
          testID="disclosure-content"
          {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
        >
          {contentChildren}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  noticeHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  inlineLinkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    alignSelf: 'stretch',
  },
  noKeyActions: { alignItems: 'flex-start' },
  // `stretch`, like `ListRow` (Controls.tsx): the toggle fills the row so
  // its hover/press wash and 44pt target span the full width, with the
  // chevron pinned to the trailing edge by the title's `flex: 1`.
  disclosureRow: { flexDirection: 'row', alignItems: 'center', alignSelf: 'stretch' },
  // No `flex: 1` here. These states are routinely rendered INSIDE a Section,
  // which is an auto-height column; a flex:1 child of one resolves to zero
  // height and the message silently disappears. Callers that want to fill the
  // screen opt in with `fill` instead.
  centered: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  fill: { flex: 1 },
  skeletonRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  skeletonText: { flex: 1 },
  skeletonStats: { flexDirection: 'row', justifyContent: 'space-between' },
  skeletonStat: { flex: 1 },
  skeletonStatWrap: { flexBasis: '47%', flexGrow: 1 },
  /** Absolute at the top inset edge, so it never takes layout space. */
  refreshLine: { position: 'absolute', top: 0, left: 0, right: 0, height: REFRESH_LINE_HEIGHT },
  /** The travelling third anchored at the inline-start (right, in RTL) edge. */
  refreshSegmentRTL: { position: 'absolute', top: 0, bottom: 0, right: 0 },
  noticeRow: { flexDirection: 'row', alignItems: 'center' },
  noticeText: { flexShrink: 1 },
  inlineLink: { fontWeight: '600' },
});
