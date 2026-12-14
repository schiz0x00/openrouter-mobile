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
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import { useIsAppActive, useTabFocused } from '../../hooks/useTabWarm';

import { retryAfterRemainingMs, type ApiError } from '../../lib/api/errors';
import { CREDITS_URL, KEYS_URL, MANAGEMENT_KEYS_URL } from '../../lib/api/capabilities';
import { openExternalOrSay } from '../../lib/external';
import { formatCountdown, formatLastUpdated, formatRelative } from '../../lib/format/dates';
import { easeInOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Button } from './Button';
import { Surface, type SurfaceLevel } from './Surface';
import { Icon, type IconName } from './Icon';
import { Text, type TextTone } from './Text';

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
 */
function useScaledLineHeight(lineHeight: number): number {
  const { fontScale } = useWindowDimensions();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return lineHeight * scale;
}

/* ------------------------------------------------------------- skeleton -- */

/**
 * Whether a `Skeleton` is already inside a `SkeletonPulse`, and so must not
 * animate itself.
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

export function SkeletonPulse({
  children,
  style,
  accessibilityLabel = 'Loading',
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  /**
   * Announced for the group. Defaults to "Loading". Pass a distinct label
   * ("Loading top models") when several pulses share a screen, or `null`
   * when an enclosing element already names the region — `null` removes the
   * pulse from the accessibility tree entirely (an explicit `undefined`
   * would just re-trigger the default, so it can never silence a pulse).
   */
  accessibilityLabel?: string | null;
}) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const active = focused && appActive;
  const opacity = useSharedValue(PULSE_TROUGH);

  React.useEffect(() => {
    if (reduceMotion || !active) {
      cancelAnimation(opacity);
      opacity.value = PULSE_REST;
      return;
    }
    opacity.value = withRepeat(
      withSequence(
        withTiming(PULSE_PEAK, { duration: 750, easing: easeInOut(theme) }),
        withTiming(PULSE_TROUGH, { duration: 750, easing: easeInOut(theme) })
      ),
      -1,
      false
    );
  }, [opacity, reduceMotion, theme, focused, appActive, active]);

  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  const silent = accessibilityLabel === null;
  return (
    <PulseContext.Provider value>
      <AnimatedView
        accessible={!silent}
        accessibilityLabel={silent ? undefined : accessibilityLabel}
        accessibilityElementsHidden={silent}
        importantForAccessibility={silent ? 'no-hide-descendants' : undefined}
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
 * The bar-row skeleton for a `RankedBars` breakdown: a caption line over an
 * 8pt track, 8pt apart, matching the ranked row's own metrics. (The old
 * `SkeletonList` avatar rows are the shape of a `ListRow`, and ranked rows
 * are not list rows — the swap moved everything below them.)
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
  const captionLineHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const groupStyle: StyleProp<ViewStyle> = [{ gap: theme.spacing.md }, style];
  const content = Array.from({ length: rows }).map((_, i) => (
    <View key={i} style={{ gap: theme.spacing.sm }}>
      <Skeleton width="45%" height={captionLineHeight} />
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
        withTiming(1, { duration: 700, easing: easeInOut(theme) }),
        withTiming(0, { duration: 0 })
      ),
      -1,
      false
    );
  }, [sweep, reduceMotion, theme, focused, appActive, active]);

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
  /** Set false when embedded inside a button (alert would nest). Default true. */
  alertRole?: boolean;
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
export function FreshnessLine({
  state,
  now,
  suffix = '',
  style,
  alertRole = true,
}: FreshnessLineProps) {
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

  return (
    <View style={style}>
      <Text
        variant="footnote"
        tone={tone}
        accessibilityRole={
          alertRole && (tone === 'danger' || tone === 'warning') ? 'alert' : undefined
        }
      >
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
  // Hover is tracked for the inline form because its feedback is a *text*
  // change (accent-pressed ink + underline) that a container style callback
  // cannot reach; the row form takes its wash from the callback's `hovered`
  // like its sibling primitives. Pressed is tracked the same way, for the
  // same reason: the pressed feedback is the hover treatment (accent-pressed
  // ink + underline), never a container opacity dim — dimming the light
  // accent label dropped it to 2.99:1 pressed.
  const [hovered, setHovered] = React.useState(false);
  const [pressed, setPressed] = React.useState(false);
  const name = accessibilityLabel ?? label;
  if (variant === 'row') {
    return (
      <Pressable
        disabled={disabled}
        onPress={onPress}
        accessibilityRole={role}
        accessibilityLabel={name}
        accessibilityHint={accessibilityHint}
        accessibilityState={disabled ? { disabled: true } : undefined}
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
          {role === 'link' ? <Icon name="external" size={14} tone="tertiary" /> : null}
          {/* Mirrored in RTL, the `ListRow` pattern (Controls.tsx): the row
              flexes across the trailing edge automatically, but the glyph
              itself still points the LTR way until it is flipped. */}
          <View style={{ transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }] }}>
            <Icon name="chevron" size={16} tone="tertiary" />
          </View>
        </View>
      </Pressable>
    );
  }
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      onHoverIn={() => {
        if (!disabled) setHovered(true);
      }}
      onHoverOut={() => setHovered(false)}
      onPressIn={() => {
        if (!disabled) setPressed(true);
      }}
      onPressOut={() => setPressed(false)}
      accessibilityRole={role}
      accessibilityLabel={name}
      accessibilityHint={accessibilityHint}
      accessibilityState={disabled ? { disabled: true } : undefined}
      hitSlop={Platform.OS === 'web' ? 0 : 13}
      style={({ focused }: { pressed: boolean; focused?: boolean }) => [
        Platform.OS === 'web' ? { minHeight: 44, justifyContent: 'center' } : null,
        // The web hover wash, for `Button`/`ListRow` parity: the same
        // `surfacePressed` fill their hover takes. Suppressed while pressed
        // (the text treatment below carries that state) and while disabled.
        hovered && !disabled && !pressed
          ? { backgroundColor: theme.colors.surfacePressed, borderRadius: theme.radius.sm }
          : null,
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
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
            is decoration on a name that already says where it goes. */}
        {role === 'link' ? (
          <Icon name="external" size={12} tone={disabled ? 'disabled' : 'accent'} />
        ) : null}
      </View>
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
}) {
  const theme = useTheme();
  if (failedCount <= 0) return null;

  const label = partialNoticeLabel(failedCount, noun, phrase);
  const retryName = retryAccessibilityLabel ?? `${label} — Retry`;
  const retryDisabled = busy || paused || disabled;

  return (
    <View style={[styles.noticeRow, { gap: theme.spacing.sm }, style]}>
      <View accessible accessibilityRole="alert" accessibilityLabel={label}>
        <Text variant="caption" tone="warning" style={styles.noticeText}>
          {label}
        </Text>
      </View>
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
}: {
  title: string;
  body?: string;
  action?: React.ReactNode;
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
          heading navigation with nothing to land on here. */}
      <Text
        variant={compact ? 'headline' : 'title3'}
        tone="primary"
        center
        numberOfLines={compact ? 2 : undefined}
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

/**
 * A bounded, never-understated wait for a `Retry-After` the server imposed.
 *
 * `formatCountdown` floors every unit (right for a cap-reset countdown, wrong
 * here: 90s floored to "1 min" invites a retry 30s early), so waits of a
 * minute or more are first rounded *up* to the next whole minute. The result
 * is bounded at every scale — "45 seconds", "2m", "1h 30m", "3d" —
 * where `formatDuration` grows unbounded minutes ("180 m 00 s").
 */
function formatWaitDuration(ms: number): string {
  if (ms < 60_000) {
    const seconds = Math.ceil(ms / 1000);
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  return formatCountdown(Math.ceil(ms / 60_000) * 60_000).replace(/^in /, '');
}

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
  if (typeof error.remedyUrl === 'string') {
    return { url: error.remedyUrl, label: error.remedyUrl.replace(/^https:\/\//, '') };
  }
  if (error.remedyUrl === null || error.authenticated === false) return null;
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
 *     (`retryAfterUntil`, via `retryAfterRemainingMs`), so remounting this
 *     state part-way through the wait counts down what is actually left
 *     instead of restarting the full wait. The tick is gated on the tab
 *     being focused and the app active (the `SkeletonPulse`/`RefreshLine`
 *     precedent — native tabs keep every screen mounted, so an ungated
 *     interval re-rendered invisible subtrees all session), scheduled at
 *     the next label change (1s under a minute, the next minute boundary
 *     above), and skipped entirely when no retry button renders.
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
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  const countdownActive = tabFocused && appActive;
  const retryMs = error.retryAfterMs;
  const retryUntil = error.retryAfterUntil;
  const [waitSeconds, setWaitSeconds] = React.useState(() =>
    Math.ceil(retryAfterRemainingMs(error) / 1000)
  );
  // Snap to the deadline on *regaining* view (render-phase adjustment, the
  // `useTabWarm` latch pattern): while blurred/backgrounded no timer runs,
  // so the displayed wait is stale by however long the screen was hidden —
  // regaining focus recomputes it from `retryAfterUntil` in the same render
  // rather than waiting for the next scheduled wake (up to a minute away
  // at minute-precision cadence). Seeded with the mount visibility, so a
  // mount already focused never snaps (the initial state is exact).
  const [prevCountdownActive, setPrevCountdownActive] = React.useState(countdownActive);
  if (countdownActive !== prevCountdownActive) {
    setPrevCountdownActive(countdownActive);
    if (countdownActive) {
      setWaitSeconds(Math.ceil(retryAfterRemainingMs(error) / 1000));
    }
  }
  // Native announcement, mirroring TextField's error transition: the
  // container's `alert` role never enters the native accessibility tree (the
  // container is not `accessible`, so its retry stays independently
  // focusable), so on native the *change* of message is announced instead.
  // Seeded with the mount message — an error already on screen at mount is
  // not a transition — and skipped on web, where the role is a live region.
  const prevMessageRef = React.useRef(error.message);
  const prevRetryRef = React.useRef(retryUntil);
  const prevBusyRef = React.useRef(busy);
  React.useEffect(() => {
    if (prevRetryRef.current !== retryUntil) {
      prevRetryRef.current = retryUntil;
      setWaitSeconds(Math.ceil(retryAfterRemainingMs(error) / 1000));
    }
    const messageChanged = prevMessageRef.current !== error.message;
    if (messageChanged) {
      prevMessageRef.current = error.message;
      // A new message is a new failure (e.g. a retry that failed again):
      // restart its wait from the deadline the new error carries, whatever
      // it is now — still the remaining wait, never a fresh full restart
      // of a wait part of which has already elapsed.
      setWaitSeconds(Math.ceil(retryAfterRemainingMs(error) / 1000));
    }
    // A retry that fails again with the *same* message is still a new
    // failure, but the message compare above cannot see it — the busy
    // true→false edge can: the read that was in flight has settled back
    // onto an error that is still present, so re-announce it instead of
    // leaving the failed retry silent. One announcement either way: a
    // changed message ending a busy read announces once, not twice.
    const busyEnded = prevBusyRef.current && !busy;
    prevBusyRef.current = busy;
    if ((messageChanged || busyEnded) && Platform.OS !== 'web') announce(error.message);
  }, [error, error.message, retryUntil, busy]);
  const waiting = waitSeconds > 0;
  // The countdown only *renders* on the retry button, so it only ticks when
  // that button renders — a non-retryable error (or no `onRetry`) has no
  // countdown to age, and an invisible 1Hz re-render of the whole subtree
  // for the length of an uncapped wait bought nothing.
  const showsCountdown = Boolean(onRetry && error.retryable);
  React.useEffect(() => {
    if (!showsCountdown) return;
    if (!countdownActive) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = retryAfterRemainingMs(error);
      if (remaining <= 0) {
        setWaitSeconds(0);
        return;
      }
      // Adaptive cadence: the label is second-precise below a minute and
      // minute-precise at/above it (`formatWaitDuration` ceils minutes), so
      // above 60s the next *visible* change is the next minute boundary —
      // sleep straight to it instead of waking every second for a label
      // that changes once a minute (or, for hour-plus waits, ~3600 times).
      const delay =
        remaining > 60_000 ? remaining - (Math.ceil(remaining / 60_000) - 1) * 60_000 : 1000;
      timer = setTimeout(() => {
        setWaitSeconds(Math.ceil(retryAfterRemainingMs(error) / 1000));
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
    // `showsCountdown`/`countdownActive` (not `waitSeconds`) so the timer is
    // rescheduled per wake, not recreated on every render.
  }, [error, countdownActive, showsCountdown]);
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
  // "Wait 60 seconds before trying again." (`retryAfterWaitRemedy`) — either
  // would print the wait twice beside `waitLabel`. Any *specific* (non-wait)
  // remedy still renders beside it. Suppression is keyed on the *presence*
  // of a server wait, not on `waitLabel`: keying it on the (derived) label
  // would resurrect the "Wait 60 seconds…" remedy the moment the countdown
  // expired and `waitLabel` suppressed itself, printing the wait above the
  // now-enabled button.
  const hasServerWait = retryMs !== undefined || retryUntil !== undefined;
  const showRemedy =
    error.remedy !== undefined && !(hasServerWait && error.remedy.startsWith('Wait '));
  const remedyLink = remedyLinkFor(error);
  const retryLabel =
    waitSeconds > 0
      ? waitSeconds < 60
        ? `Try again in ${waitSeconds}s`
        : `Try again in ${formatWaitDuration(waitSeconds * 1000)}`
      : 'Try again';
  return (
    <View
      style={[
        styles.centered,
        fill ? styles.fill : null,
        { paddingVertical: compact ? theme.spacing.xl : theme.spacing.huge },
        style,
      ]}
      accessibilityRole="alert"
    >
      <View style={{ marginBottom: theme.spacing.md }}>
        <Icon name="warning" size={STATE_ICON_SIZE} tone="danger" />
      </View>
      {/* Primary tone, never danger: the icon and the `alert` role carry the
          severity. A whole server message set in danger red reads as alarm
          rather than information, and on long messages it becomes a large
          red headline shouting over the remedy under it. */}
      {/* The container's `alert` role is the web live region; on native it
          is inert (the container is not an accessible stop, so the retry
          stays independently focusable) and the announce-on-change effect
          above carries the announcement instead. The headline itself also
          carries the `header` role, so on a screen this state replaces,
          heading navigation lands on what went wrong instead of past it. */}
      <Text
        variant={compact ? 'headline' : 'title3'}
        center
        tone="primary"
        accessibilityRole="header"
      >
        {error.message}
      </Text>
      {showRemedy ? (
        <Text
          variant="callout"
          tone="secondary"
          center
          style={{ marginTop: theme.spacing.sm, maxWidth: 340 }}
        >
          {error.remedy}
        </Text>
      ) : null}
      {waitLabel ? (
        <Text
          variant="callout"
          tone="secondary"
          center
          style={{ marginTop: showRemedy ? theme.spacing.xs : theme.spacing.sm, maxWidth: 340 }}
        >
          {waitLabel}
        </Text>
      ) : null}
      {remedyAction ??
        (remedyLink ? (
          <InlineLink
            role="link"
            variant="row"
            label={remedyLink.label}
            onPress={() => void openExternalOrSay(remedyLink.url, announce, remedyLink.label)}
            accessibilityHint="Opens openrouter.ai in your browser"
            style={{ marginTop: theme.spacing.md }}
          />
        ) : null)}
      {onRetry && error.retryable ? (
        <Button
          label={retryLabel}
          onPress={onRetry}
          loading={busy}
          disabled={waitSeconds > 0 || paused}
          style={{ marginTop: theme.spacing.xl }}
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
  defaultOpen = false,
  style,
}: {
  title?: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const [open, setOpen] = React.useState(defaultOpen);
  const rotation = useSharedValue(defaultOpen ? 90 : 0);
  // The `ToggleRow` guard (ToggleRow.tsx): the shared value is seeded at its
  // final angle, so scheduling `withTiming` to that same angle on mount —
  // and on every theme-identity change, previously in the deps — was a
  // full-duration no-op animation per instance (eight Settings disclosures
  // warming blurred in one mount; all of them again on a theme flip).
  // Track the last target instead: first run and unchanged targets settle
  // directly, only an actual flip animates. Motion tokens are read through
  // a ref so `theme` stays out of the deps — a theme flip repaints the tree
  // and must not re-run this effect app-wide.
  const prevTargetRef = React.useRef<number | null>(null);
  const themeRef = React.useRef(theme);
  React.useEffect(() => {
    themeRef.current = theme;
  }, [theme]);
  React.useEffect(() => {
    const target = open ? 90 : 0;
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
  }, [open, reduceMotion, rotation]);
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));
  // Expanding inserts the content *below* the toggle with no scroll or focus
  // move, so at large type (or below the fold) pressing the toggle visibly
  // does nothing near the control and a keyboard/screen-reader user tabs
  // straight past the new text to the next control. On a closed→open
  // transition, move focus into the revealed content wrapper: on web
  // `tabIndex={-1}` + `focus()` scrolls it into view; on native
  // `setAccessibilityFocus` lands assistive-tech focus on it (iOS; Android's
  // implementation is a stub, where the toggle's own expanded state is the
  // announcement). Seeded with the initial state so a `defaultOpen` mount
  // never steals focus. The wrapper is deliberately not `accessible`, so
  // the children's own stops are preserved — it is a focus *landing*, not a
  // grouped element.
  const contentRef = React.useRef<View>(null);
  const prevOpenRef = React.useRef(open);
  React.useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open || wasOpen) return;
    const node = contentRef.current;
    if (!node) return;
    if (Platform.OS === 'web') {
      const el = node as unknown as { focus?: () => void };
      el.focus?.();
    } else {
      const tag = findNodeHandle(node);
      const target = tag ?? node;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    }
  }, [open]);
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
          focused
            ? {
                outlineColor: theme.colors.accent,
                outlineWidth: 2,
                outlineStyle: 'solid' as const,
              }
            : null,
        ]}
      >
        <Text variant="captionStrong" tone="secondary" style={styles.noticeText}>
          {title}
        </Text>
        {/* Mirrored in RTL (the `ListRow` pattern in Controls.tsx): the
            wrapper flip turns the closed chevron from pointing right to
            pointing left — the *mirrored* rotation — while the open
            chevron, rotated to point down, is unchanged by a horizontal
            mirror, so the 90deg rotation itself needs no sign change. */}
        <View style={{ transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }] }}>
          <Animated.View style={chevronStyle}>
            <Icon name="chevron" size={16} tone="tertiary" />
          </Animated.View>
        </View>
      </Pressable>
      {open ? (
        <View
          ref={contentRef}
          testID="disclosure-content"
          {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
        >
          {children}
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
  disclosureRow: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start' },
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
