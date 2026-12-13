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
 *     which is *not* an error and must not look like one
 *   - a set of **one-line** notices for the states where data is already on
 *     screen and must stay there: refresh in flight, refresh failed, stale,
 *     offline, partially loaded. These never replace the content and never
 *     become a card or a modal.
 */

import React from 'react';
import {
  AccessibilityInfo,
  I18nManager,
  Pressable,
  StyleSheet,
  Text as RNText,
  View,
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

import type { ApiError } from '../../lib/api/errors';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
  type GatedCapability,
} from '../../lib/api/capabilities';
import { openExternal } from '../../lib/external';
import { formatLastUpdated, formatRelative } from '../../lib/format/dates';
import { easeInOut } from '../../theme/motion';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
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

/**
 * §6.9 names a `footnote` token for every one of these lines — "the 'updated 4m
 * ago' line" is its own row in §6.5's table — and the shipped scale has no
 * `footnote`. Its 13pt slot is `caption` (13/18), which is what every
 * "Updated…" line in the app already uses, so that is what these render at
 * rather than a new token bolted on for two call sites. Logged as a §6.5
 * divergence rather than fixed here.
 */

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
  /** Announced for the group. Defaults to "Loading". The blocks inside are silent. */
  accessibilityLabel?: string;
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

  return (
    <PulseContext.Provider value>
      <AnimatedView
        accessible={accessibilityLabel !== undefined}
        accessibilityLabel={accessibilityLabel}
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

/** A stack of skeleton lines matching a list row's proportions. */
export function SkeletonList({ rows = 6, style }: { rows?: number; style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  // Join an enclosing pulse instead of nesting a second one: an outer region
  // (the Overview's initial skeleton) already animates as one, and a nested
  // pulse would multiply opacity animations and deepen the trough.
  const pulsed = React.useContext(PulseContext);
  const groupStyle: StyleProp<ViewStyle> = [{ gap: theme.spacing.sm }, style];
  const content = Array.from({ length: rows }).map((_, i) => (
    <View key={i} style={styles.skeletonRow}>
      <Skeleton width={44} height={44} radius={theme.radius.sm} />
      <View style={styles.skeletonText}>
        <Skeleton width="55%" height={13} />
        <Skeleton width="35%" height={11} style={{ marginTop: 8 }} />
      </View>
      <Skeleton width={56} height={13} />
    </View>
  ));
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle} accessibilityLabel="Loading">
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
export function SkeletonStats({ count = 3 }: { count?: number }) {
  const theme = useTheme();
  const pulsed = React.useContext(PulseContext);
  const groupStyle: StyleProp<ViewStyle> = [styles.skeletonStats, { gap: theme.spacing.lg }];
  const content = Array.from({ length: count }).map((_, i) => (
    <View key={i} style={styles.skeletonStat}>
      <Skeleton width={56} height={theme.type.overline.lineHeight} />
      <Skeleton
        width={84}
        height={theme.type.title2.lineHeight}
        style={{ marginTop: theme.spacing.xs + 2 }}
      />
    </View>
  ));
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle}>{content}</SkeletonPulse>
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
export function SkeletonChart({ height = 190 }: { height?: number }) {
  const theme = useTheme();
  const pulsed = React.useContext(PulseContext);
  const groupStyle: StyleProp<ViewStyle> = { gap: theme.spacing.sm };
  const content = (
    <>
      <Skeleton width="42%" height={22} />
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
      <Skeleton width="100%" height={22} />
    </>
  );
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle}>{content}</SkeletonPulse>
  );
}

/**
 * The bar-row skeleton for a `RankedBars` breakdown: a caption line over an
 * 8pt track, 8pt apart, matching the ranked row's own metrics. (The old
 * `SkeletonList` avatar rows are the shape of a `ListRow`, and ranked rows
 * are not list rows — the swap moved everything below them.)
 */
export function SkeletonBars({ rows = 3, style }: { rows?: number; style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  const pulsed = React.useContext(PulseContext);
  const groupStyle: StyleProp<ViewStyle> = [{ gap: theme.spacing.md }, style];
  const content = Array.from({ length: rows }).map((_, i) => (
    <View key={i} style={{ gap: theme.spacing.sm }}>
      <Skeleton width="45%" height={theme.type.caption.lineHeight} />
      <Skeleton height={8} radius={theme.radius.pill} />
    </View>
  ));
  return pulsed ? (
    <View style={groupStyle}>{content}</View>
  ) : (
    <SkeletonPulse style={groupStyle}>{content}</SkeletonPulse>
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

  const animatedStyle = useAnimatedStyle(() => ({
    // A fixed third of the width travelling the full width: the rule is always
    // the same length and the edge it leaves from is always the left edge.
    transform: [{ translateX: `${sweep.value * 200}%` }],
    width: '33.33%',
  }));

  return (
    <View
      testID="refresh-line"
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={undefined}
      style={[styles.refreshLine, { backgroundColor: theme.colors.accent }, style]}
      // Absolute at the top of whatever it is placed in — the caller pins it to
      // the screen's top inset edge. Full width when motion is reduced, so the
      // line still reads as "something is happening".
      pointerEvents="none"
    >
      {reduceMotion ? null : <AnimatedView style={[StyleSheet.absoluteFill, animatedStyle]} />}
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
  let text: string;
  let tone: TextTone;
  switch (state.kind) {
    case 'offline':
      text = `Offline · showing data from ${formatRelative(state.updatedAt, clock)}`;
      tone = 'info';
      break;
    case 'refreshFailed':
      text = `Couldn't refresh · showing data from ${formatRelative(state.updatedAt, clock)}`;
      tone = 'danger';
      break;
    case 'stale': {
      text = formatLastUpdated(state.updatedAt, clock);
      // §6.9: "switches to `warning` past 15 min". Not dismissible — a stale
      // figure the user cannot see the age of is the failure this prevents.
      tone = clock - state.updatedAt > STALE_WARNING_MS ? 'warning' : 'tertiary';
      break;
    }
    case 'current':
      text = formatLastUpdated(state.updatedAt, clock);
      tone = 'tertiary';
      break;
  }

  return (
    <View style={style}>
      <Text
        variant="caption"
        tone={tone}
        accessibilityRole={tone === 'danger' || tone === 'warning' ? 'alert' : undefined}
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
 */
export function PreviousWindowNote() {
  return (
    <Text variant="caption" tone="tertiary">
      Showing previous window
    </Text>
  );
}

/**
 * Announce a transient confirmation to assistive technology: a copy
 * succeeding, a search settling on "N of M match", a freshness line flipping
 * to offline. `AccessibilityInfo.announceForAccessibility` speaks on both
 * iOS and Android in RN 0.86, so one call is the whole helper — layering an
 * `accessibilityLiveRegion` on the same message would announce it twice.
 * Callers own the timing (debounce search counts; announce state flips, not
 * ticks); this only guards the empty string.
 */
export function announce(message: string): void {
  if (!message) return;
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
 * to, the docs link inside the gated card. Shared so the two are the *same*
 * control — an accent label, a pressed state, and a 44 pt effective target
 * (the 13 pt `hitSlop` makes up the difference between the 18 pt line box and
 * the house minimum). A bare `Text onPress` has none of the three.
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
}: {
  label: string;
  onPress: () => void;
  /** `link` for a target outside the app, `button` for an in-app action. */
  role?: 'button' | 'link';
  variant?: 'inline' | 'row';
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  if (variant === 'row') {
    return (
      <Pressable
        onPress={onPress}
        accessibilityRole={role}
        accessibilityLabel={label}
        style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
          styles.inlineLinkRow,
          {
            minHeight: 44,
            backgroundColor: theme.colors.surface,
            borderWidth: theme.hairline,
            borderColor: theme.colors.border,
            borderRadius: theme.radius.md,
            paddingHorizontal: theme.spacing.md,
          },
          pressed ? { opacity: theme.press.opacity } : null,
          focused
            ? {
                outlineColor: theme.colors.accent,
                outlineWidth: 2,
                outlineStyle: 'solid' as const,
              }
            : null,
          style,
        ]}
      >
        <Text variant="captionStrong" tone="accent" style={styles.noticeText}>
          {label}
        </Text>
        {/* Mirrored in RTL, the `ListRow` pattern (Controls.tsx): the row
            flexes across the trailing edge automatically, but the glyph
            itself still points the LTR way until it is flipped. */}
        <View style={{ transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }] }}>
          <Icon name="chevron" size={16} tone="tertiary" />
        </View>
      </Pressable>
    );
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={role}
      accessibilityLabel={label}
      hitSlop={13}
      style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
        pressed ? { opacity: theme.press.opacity } : null,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
      <RNText
        style={[
          styles.inlineLink,
          { color: theme.colors.accent, fontSize: theme.type.caption.fontSize },
        ]}
      >
        {label}
      </RNText>
    </Pressable>
  );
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
}: {
  failedCount: number;
  /** Plural noun for what failed to load, e.g. "model". */
  noun?: string;
  onRetry?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  if (failedCount <= 0) return null;

  const label = `${failedCount} ${noun}${failedCount === 1 ? '' : 's'} failed to load`;
  const retryLabel = 'Retry';

  return (
    <View style={[styles.noticeRow, { gap: theme.spacing.sm }, style]}>
      <View accessible accessibilityRole="alert" accessibilityLabel={label}>
        <Text variant="caption" tone="warning" style={styles.noticeText}>
          {label}
        </Text>
      </View>
      {onRetry ? <InlineLink label={retryLabel} onPress={onRetry} /> : null}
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
        variant={compact ? 'title3' : 'headline'}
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
 * Renders an `ApiError` honestly: the message we wrote (never a raw response
 * body), the remedy, and a retry only when retrying could plausibly work.
 *
 * §6.9's first-load error row is "`danger` icon + `title3` + `callout` naming
 * the **actual cause** + one filled retry", so this carries an icon (a state
 * is never signalled by colour alone, §6.3) and exactly one **filled** retry —
 * a secondary button there reads as "there is something better to do", and
 * there is not.
 */
export function ErrorState({
  error,
  onRetry,
  busy = false,
  compact = false,
  fill = false,
  style,
}: {
  error: ApiError;
  onRetry?: () => void;
  /**
   * The retry is in flight. Renders the button's loading state (spinner +
   * disabled + `busy` announced) so a tap on "Try again" is visibly
   * acknowledged instead of leaving a live button over a paused read.
   */
  busy?: boolean;
  compact?: boolean;
  /** Grow to fill the parent. Off by default, so nesting works. */
  fill?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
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
      {/* The container is the `alert`; the headline itself also carries the
          `header` role, so on a screen this state replaces, heading
          navigation lands on what went wrong instead of past it. */}
      <Text variant="headline" center tone="primary" accessibilityRole="header">
        {error.message}
      </Text>
      {error.remedy ? (
        <Text
          variant="callout"
          tone="secondary"
          center
          style={{ marginTop: theme.spacing.sm, maxWidth: 340 }}
        >
          {error.remedy}
        </Text>
      ) : null}
      {onRetry && error.retryable ? (
        <Button
          label="Try again"
          onPress={onRetry}
          loading={busy}
          style={{ marginTop: theme.spacing.xl }}
        />
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------------- gated -- */

/**
 * The current credential cannot reach this feature.
 *
 * Deliberately calm: this is a property of the key the user chose, not a
 * failure, and it must not be styled like one. §6.9 is blunt about it — "Not an
 * error — an onboarding state", a full-width explanatory card with a docs link
 * and **two** actions, because there are exactly two things a reader in this
 * state can do about it: go and make a Management key, or bring a different one.
 *
 * Both actions are **required props**, and that is the whole point of the
 * signature: §6.9 asks for the pair, so a caller that can only offer one route
 * out of the state cannot render this card at all. An optional second action
 * would be dropped at exactly the call sites that are hardest to reach — the
 * ones nobody looks at — which is where the single-action version of this card
 * already was.
 *
 * The copy lives in `MANAGEMENT_REQUIRED_COPY` (`lib/api/capabilities`), keyed
 * by capability, so a screen cannot invent its own wording for the same blocked
 * route; the two labels live beside it in `MANAGEMENT_REQUIRED_STATE`, for the
 * same reason.
 */
export interface GatedStateProps {
  /**
   * Typed as the *gated* subset, so a capability no regular key has and no
   * `GatedState` copy exists for is a compile error at the call site rather
   * than a component that renders `null`.
   */
  capability: GatedCapability;
  /** [Create a management key] — opens OpenRouter's Management-key page. */
  onCreateManagementKey: () => void;
  /** [Paste a different key] — opens this app's key entry. */
  onPasteKey: () => void;
  style?: StyleProp<ViewStyle>;
}

export function GatedState({
  capability,
  onCreateManagementKey,
  onPasteKey,
  style,
}: GatedStateProps) {
  const theme = useTheme();
  // Total by construction: `GatedCapability` is derived from the record's own
  // keys. The guard stays as a runtime backstop rather than a cast, so a
  // caller that reaches this through `any` still gets a real state.
  const copy = MANAGEMENT_REQUIRED_COPY[capability];
  if (!copy) return null;

  return (
    <Surface level="sunken" padding={theme.spacing.lg} style={style}>
      <Text variant="overline" tone="tertiary">
        Requires a Management key
      </Text>
      <Text variant="bodyStrong" style={{ marginTop: 6 }}>
        {copy.title}
      </Text>
      <Text variant="callout" tone="secondary" style={{ marginTop: 6 }}>
        {copy.body}
      </Text>
      {/* §6.9's "docs link". It is not decoration: the two buttons below are
          how the user leaves the state, and this is how they find out whether
          a Management key is something they want to create with whatever
          privileges it carries. `accessibilityRole="link"` because it leaves
          the app, which the two buttons below it do not both do. */}
      <View style={{ marginTop: theme.spacing.sm }}>
        <InlineLink
          role="link"
          label="How Management keys work"
          onPress={() => openExternal(MANAGEMENT_KEYS_DOCS_URL)}
        />
      </View>
      <View style={[styles.gateActions, { marginTop: theme.spacing.lg }]}>
        <Button
          label={MANAGEMENT_REQUIRED_STATE.actions.createManagementKey}
          size="sm"
          onPress={onCreateManagementKey}
          accessibilityHint="Opens openrouter.ai in your browser"
        />
        <Button
          label={MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey}
          size="sm"
          variant="secondary"
          onPress={onPasteKey}
        />
      </View>
    </Surface>
  );
}

/* ------------------------------------------------------------ no-key -- */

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
 * open — collapsed depth costs no layout and no screen-reader stops.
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
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <View style={style}>
      <Pressable
        onPress={() => setOpen((value) => !value)}
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: open }}
        style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
          styles.disclosureRow,
          { minHeight: 44, gap: theme.spacing.sm },
          pressed ? { opacity: theme.press.opacity } : null,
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
          <Icon
            name="chevron"
            size={16}
            tone="tertiary"
            style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}
          />
        </View>
      </Pressable>
      {open ? children : null}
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
  /** Absolute at the top inset edge, so it never takes layout space. */
  refreshLine: { position: 'absolute', top: 0, left: 0, right: 0, height: REFRESH_LINE_HEIGHT },
  noticeRow: { flexDirection: 'row', alignItems: 'center' },
  noticeText: { flexShrink: 1 },
  inlineLink: { fontWeight: '600' },
  // §6.9: "a full-width explanatory card". Two actions side by side on a 320pt
  // phone is 150pt each, which the Button label layer already ellipsizes; a
  // column would be safer and is what a narrow phone really wants.
  gateActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, alignItems: 'center' },
});
