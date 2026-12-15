/**
 * Loading, empty, error and gated states. Skeletons match the shape of the content
 * (never a centred spinner); notices are one line and never replace data already on
 * screen.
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
 * The user's font scale, for sizing placeholder boxes that reserve a text line's space:
 * RN scales text line heights by fontScale but not dp values, so unscaled slots shift
 * layout when real text lands.
 */
export function useScaledLineHeight(lineHeight: number): number {
  return lineHeight * useDisplayFontScale();
}

// Motion tokens through a ref: theme identity changes on a flip but the
// tokens are constants in both themes, so `theme` in a loop effect's deps
// would cancel and restart the animation (resetting its phase) per flip.
function useThemeRef(theme: ReturnType<typeof useTheme>) {
  const ref = React.useRef(theme);
  React.useEffect(() => {
    ref.current = theme;
  }, [theme]);
  return ref;
}

/* ------------------------------------------------------------- skeleton -- */

/**
 * True when an ancestor `SkeletonPulse` already owns the region's one animation; nested
 * pulses and compound skeletons then render static blocks.
 */
const PulseContext = React.createContext(false);

/**
 * One animation for a whole group of skeletons: a pulse wraps the group in a single
 * animated view, bare `Skeleton`s are static, and nested pulses join the ancestor's
 * animation (accessibility shell only) so a region runs exactly one animation.
 */
/**
 * Pulse trough/peak/rest. The 0.75 trough is a contrast floor against `surface`;
 * reduced motion rests at the midpoint.
 */
const PULSE_TROUGH = 0.75;
const PULSE_PEAK = 1;
const PULSE_REST = 0.85;

/**
 * The one pulse shared by every outermost `SkeletonPulse`, refcounted by active pulses
 * (focused + app active + motion allowed): the first claim starts the loop and the last
 * release cancels and rests it, so blurred or backgrounded pulses never keep animating.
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
   * Announced for the group (default "Loading"); `null` silences this pulse's own stop.
   * A silent outermost pulse still provides the animation without hiding descendants.
   */
  accessibilityLabel?: string | null;
};

export function SkeletonPulse(props: SkeletonPulseProps) {
  // Inside an ancestor pulse: accessibility shell only — the ancestor's animation
  // already pulses the subtree.
  const pulsingAncestor = React.useContext(PulseContext);
  return pulsingAncestor ? (
    <NestedSkeletonPulseShell {...props} />
  ) : (
    <AnimatingSkeletonPulse {...props} />
  );
}

/**
 * A nested pulse's accessibility shell: a plain view carrying this pulse's label, or
 * subtree-hiding when silent (it sits inside an already-labelled region). No own
 * animation.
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
 * The outermost pulse: provides `PulseContext`, reads the shared app-wide pulse value,
 * and keeps its own accessibility label. A silent outermost pulse hides nothing —
 * descendants keep their stops.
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
  const opacity = sharedPulseOpacity();
  const themeRef = useThemeRef(theme);

  // Claim lifecycle: becoming active claims the shared pulse (0→1 starts it); losing
  // focus/active/motion or unmounting releases (1→0 cancels and rests it). Only the
  // counted path returns a cleanup.
  React.useEffect(() => {
    const shared = sharedPulseOpacity();
    if (reduceMotion) {
      // Reduce Motion is app-global, so resting the shared value here cannot strand a
      // sibling.
      if (pulseAnimationRunning) {
        cancelAnimation(shared);
        pulseAnimationRunning = false;
      }
      shared.value = PULSE_REST;
      return;
    }
    if (!active) {
      // Blurred/backgrounded: hold no claim and touch nothing; refocus re-claims
      // cleanly.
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
  }, [reduceMotion, active, themeRef]);

  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  const silent = accessibilityLabel === null;
  return (
    <PulseContext.Provider value>
      <AnimatedView
        accessible={!silent}
        accessibilityLabel={silent ? undefined : accessibilityLabel}
        // Web only: RNW drops `accessible` and maps the label to a bare
        // `aria-label` on a generic div, and generic-role naming is
        accessibilityRole={Platform.OS === 'web' && !silent ? 'progressbar' : undefined}
        // No subtree-hiding here: this outermost pulse must not swallow descendants'
        // own stops (see `NestedSkeletonPulseShell`).
        style={[animatedStyle, style]}
      >
        {children}
      </AnimatedView>
    </PulseContext.Provider>
  );
}

// Compound skeletons join an enclosing pulse instead of nesting a second
// one (which would multiply opacity animations and deepen the trough).
function SkeletonGroup({
  style,
  accessibilityLabel,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string | null;
  children: React.ReactNode;
}) {
  const pulsed = React.useContext(PulseContext);
  return pulsed ? (
    <View style={style}>{children}</View>
  ) : (
    <SkeletonPulse style={style} accessibilityLabel={accessibilityLabel}>
      {children}
    </SkeletonPulse>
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
 * Skeleton rows at `ListRow` geometry (56pt min height, 36pt leading slot) so rows do
 * not grow when data lands.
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
  // Block heights are the line boxes the real row's texts will occupy, scaled by font
  // size so rows do not grow when data lands.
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
  return (
    <SkeletonGroup style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonGroup>
  );
}

/**
 * Stat-shaped skeleton at real line-box heights (overline + title2 + gap), scaled by
 * font size.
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
  return (
    <SkeletonGroup style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonGroup>
  );
}

/** Relative bar heights for the chart skeleton's plot area. */
const SKELETON_CHART_BARS = [0.45, 0.7, 0.55, 0.85, 0.62] as const;

/**
 * Chart-shaped skeleton: readout strip, bar plot at `height`, baseline, axis strip —
 * the block seen while loading matches the real chart.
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
  return (
    <SkeletonGroup style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonGroup>
  );
}

/**
 * RankedBars-shaped skeleton at the real row's metrics (two caption lines capped at
 * 1.3x font scale, 6pt header margin, 8pt track, 6pt row padding).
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
  return (
    <SkeletonGroup style={groupStyle} accessibilityLabel={accessibilityLabel}>
      {content}
    </SkeletonGroup>
  );
}

/* -------------------------------------------------------------- refresh -- */

/**
 * Refresh-in-flight line: a 2px accent rule pinned to the top edge. Non-blocking
 * (`pointerEvents="none"`, absolute) so it never intercepts pull-to-refresh or covers
 * data on screen.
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

  const themeRef = useThemeRef(theme);
  // Under Reduce Motion the rule sits at full width with no sweep.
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
    // The instant reset is a zero-duration timing: every step of a Reanimated sequence
    // must be an animation.
    sweep.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 700, easing: easeInOut(themeRef.current) }),
        withTiming(0, { duration: 0 })
      ),
      -1,
      false
    );
  }, [sweep, reduceMotion, focused, appActive, active, themeRef]);

  // RTL: the segment anchors at the right (inline-start) edge and sweeps left;
  // `I18nManager.isRTL` is a launch-time constant.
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
 * The four mutually exclusive "data is on screen, but…" lines — one discriminated
 * union, so offline replaces the age line instead of stacking on it.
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
 * One-line freshness notice at the footnote token. No `alert` role (the line ticks, so
 * transitions are announced by the caller instead).
 */
export function FreshnessLine({ state, now, suffix = '', style }: FreshnessLineProps) {
  // `now` defaults to a lazy-init `Date.now()` so renders stay pure; callers that tick
  // pass their own.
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

  // No `alert` role: this line ticks and would re-announce forever; transition
  // announcements are the caller's job.
  return (
    <View style={style}>
      <Text variant="footnote" tone={tone}>
        {`${text}${suffix}`}
      </Text>
    </View>
  );
}

/**
 * "Showing previous window" under a section serving the previous range. Always mounted
 * (empty reserved slot when hidden) so toggling never shifts layout.
 */
export function PreviousWindowNote({
  visible = true,
}: {
  /** Default true, for callers that mount it only while the note shows. */
  visible?: boolean;
}) {
  const theme = useTheme();
  // Scaled slot height: a raw dp reserve would shift layout a full line at large type.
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
 * Lazily created singleton behind web `announce()`; lives for the page's lifetime as
 * the one permanent live region.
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
 * Announce a transient confirmation to assistive tech. Native uses `AccessibilityInfo`;
 * web writes to the singleton aria-live region (RNW's announce is a stub). Repeats
 * alternate a trailing no-break space so they re-announce.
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
 * Empty the web live region (keeping the node) so account-derived text does not survive
 * a credential wipe in the DOM. Called by the app root on credential-epoch change.
 */
export function clearAnnounceRegion(): void {
  if (Platform.OS !== 'web') return;
  webAnnounceSuffix = false;
  if (webAnnounceNode) webAnnounceNode.textContent = '';
}

/**
 * Announces the credential pending-to-settled edge once, when focused and
 * active. Seeded from the mount value, so an already-settled mount stays
 * silent; settling while blurred/backgrounded announces on return.
 * Renders nothing.
 */
export function CredentialSettleAnnouncer({
  pending,
  copy,
}: {
  pending: boolean;
  copy: string | null;
}) {
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const wasPendingRef = React.useRef(pending);
  React.useEffect(() => {
    if (!focused || !appActive) return;
    const wasPending = wasPendingRef.current;
    wasPendingRef.current = pending;
    if (wasPending && !pending && copy) announce(copy);
  }, [focused, appActive, pending, copy]);
  return null;
}

/**
 * True when a first read is pending but paused/offline, so screens say "offline" with a
 * retry instead of holding a skeleton indefinitely.
 */
export function isOfflinePending(
  isPending: boolean,
  fetchStatus: 'fetching' | 'paused' | 'idle',
  online: boolean
): boolean {
  return isPending && (fetchStatus === 'paused' || !online);
}

/**
 * Footnote-sized inline text action ("Retry", docs links): accent label, pressed state,
 * 44pt effective target. `variant="row"` is the full-width 44pt form for a screen's
 * primary remedy link.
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
  // Hover/pressed feedback comes from Pressable callbacks, never component state — no
  // whole-link re-render per flip. Pressed uses accent-pressed ink + underline, not an
  // opacity dim (which dropped contrast).
  const name = accessibilityLabel ?? label;
  // Web link keyboard activation: RNW renders no anchor and suppresses onPress on keyup
  // for links, so Enter fires once on keydown (repeat/disabled guarded). Button-role
  // links need no handler — RNW activates those itself.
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
           before the chevron — the `ListRow` pairing (Controls.tsx). The */}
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
        // Caller style appended last so a documented 44pt box is not dropped on native.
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
           too — the row variant's pairing (above). The accessible name is */}
          {role === 'link' ? (
            <RowExternal size={12} tone={disabled ? 'disabled' : 'accent'} />
          ) : null}
        </View>
      )}
    </Pressable>
  );
}

/**
 * The sentence a `PartialNotice` says: bare or collective nouns read as subjects
 * ("Couldn't refresh the key list"); only a single countable noun keeps the count.
 * `phrase` overrides all of it.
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

// Native announcement for a changing alert text: the `alert` role never
// speaks on native, so changes are announced instead. Seeded with the mount
function useAnnounceOnChange(text: string | null, enabled: boolean, announceOnMount: boolean) {
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  const prevRef = React.useRef<string | null>(announceOnMount ? null : text);
  React.useEffect(() => {
    if (!enabled || Platform.OS === 'web') return;
    if (!tabFocused || !appActive) return;
    const prev = prevRef.current;
    prevRef.current = text;
    if (text !== null && prev !== text) announce(text);
  }, [enabled, text, tabFocused, appActive]);
}

/**
 * Partial-failure row: render what loaded, mark the gap inline, retry beside the
 * sentence — never a modal.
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
   * Epoch-ms Retry-After deadline: the retry stays disabled with a visible and spelled
   * countdown until it elapses, re-enabling itself without a parent re-render.
   */
  disabledUntil?: number;
  /**
   * Opt out of the assertive `alert` role and native announcement when a
   * `FreshnessNote` flip already announces the same failure.
   */
  alert?: boolean;
  /**
   * Announce the mount label once on native too — for conditionally mounted notices
   * where the mount IS the failure arriving.
   */
  announceOnMount?: boolean;
}) {
  const theme = useTheme();
  const label = partialNoticeLabel(failedCount, noun, phrase);
  const presentLabel = failedCount > 0 ? label : null;
  useAnnounceOnChange(presentLabel, alert, announceOnMount);
  const deadlineNow = useRetryDeadlineNow(disabledUntil);
  const waitSeconds =
    disabledUntil === undefined ? 0 : Math.max(0, Math.ceil((disabledUntil - deadlineNow) / 1000));
  const waiting = waitSeconds > 0;
  if (failedCount <= 0) return null;

  const baseRetryName = retryAccessibilityLabel ?? `${label} — Retry`;
  // The spelled wait joins the retry's accessible name while counting down; the
  // announced label stays static so ticks never re-announce.
  const retryName = waiting
    ? `${baseRetryName} — try again in ${formatWaitDurationSpelled(waitSeconds * 1000)}`
    : baseRetryName;
  const retryDisabled = busy || paused || disabled || waitSeconds > 0;
  // The visible wait renders outside the alert-labelled view so per-second ticks do not
  // re-announce; `tabular` keeps the row width steady.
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
 * A quiet, non-blocking statement (title + body) about the data around it. Never a
 * dialog; distinct from `EmptyState`, `ErrorState` and `PartialNotice`.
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
   * Surface treatment; `sunken` is the quiet wells variant.
   */
  level?: SurfaceLevel;
  /** Announces as an alert and takes a tone-coloured border. */
  alert?: boolean;
  /**
   * Announce the mount text once on native — for an alert notice conditionally mounted
   * mid-session, whose appearance is the transition.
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
  const alertText = `${title} ${body}`;
  useAnnounceOnChange(alertText, alert, announceOnMount);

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

// The sunken glyph disc shared by the compact empty state and the no-key
// card. Sunken vs surface is ~1.05:1 in both themes, so the disc needs the
// `borderStrong` edge or it is invisible.
function StateIconDisc({ icon, style }: { icon: IconName; style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  return (
    <View
      style={[
        {
          width: STATE_ICON_SIZE * 2,
          height: STATE_ICON_SIZE * 2,
          borderRadius: theme.radius.pill,
          backgroundColor: theme.colors.surfaceSunken,
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
          alignItems: 'center',
          justifyContent: 'center',
        },
        style,
      ]}
    >
      <Icon name={icon} size={STATE_ICON_SIZE} tone="tertiary" />
    </View>
  );
}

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
   * Ref forwarded to the title `Text` so a screen can move accessibility focus to this
   * heading.
   */
  titleRef?: React.Ref<React.ComponentRef<typeof Text>>;
  /**
   * Optional 28px composition icon; the filtered-to-zero form deliberately has none.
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
          <StateIconDisc icon={icon} style={{ marginBottom: theme.spacing.md }} />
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
       heading for this state, and gating the role on `compact` left */}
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

// Compact vs spelled wait formats come from `lib/format/dates`; only accessible names
// spell the wait out.

/**
 * The tappable destination behind a URL remedy. The error's carried `remedyUrl` wins;
 * `null` or unauthenticated suppresses the link rather than guessing a page.
 */
function remedyLinkFor(error: ApiError): { url: string; label: string } | null {
  // Unauthenticated/`null` remedy suppresses the link before the carried-URL return — a
  // string URL must never render for a key-less request.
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
 * Renders an `ApiError`: its message, remedy, a tappable URL opener when the remedy
 * carries one, and a retry only when retryable. A server Retry-After wait is shown and
 * counted down with the retry disabled until it elapses.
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
   * Announce the mount message once on native — for a state that replaces content
   * mid-session, where the mount is the transition.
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
   */
  paused?: boolean;
  compact?: boolean;
  /** Grow to fill the parent. Off by default, so nesting works. */
  fill?: boolean;
  /**
   * `center` (default) is the full-screen error form; `start` lead-aligns everything
   * with no horizontal padding (the in-card form).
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
  // Countdown derives from the shared per-deadline ticker (`useRetryDeadlineNow`), so
  // mounting part-way through counts only what remains.
  const deadlineNow = useRetryDeadlineNow(retryUntil);
  const waitSeconds =
    retryUntil === undefined ? 0 : Math.max(0, Math.ceil((retryUntil - deadlineNow) / 1000));
  // If the remedy opener fails, the same sentence renders as visible text under the
  // row, not announce-only.
  const [remedyOpenFailed, setRemedyOpenFailed] = React.useState(false);
  // Press epoch + in-flight latch: a settlement arriving after the error changed is
  // dropped whole — no text, no announcement, no latch theft.
  const remedyEpochRef = React.useRef(0);
  const remedyInFlightRef = React.useRef(false);
  // Native announcement of message changes (the `alert` role is inert on native),
  // seeded silent at mount unless `announceOnMount`; gated on focus + active without
  // advancing refs while inactive, so a blurred change speaks once on return.
  const prevMessageRef = React.useRef<string | null>(announceOnMount ? null : error.message);
  const prevRemedyRef = React.useRef(error.remedy);
  const prevBusyRef = React.useRef(busy);
  // Busy-start texts captured at the busy rising edge so the web busy-ended
  // announcement compares against pre-retry texts.
  const busyStartRef = React.useRef<{ message: string | null; remedy: string | undefined } | null>(
    busy ? { message: error.message, remedy: error.remedy } : null
  );
  React.useEffect(() => {
    if (!countdownActive) return;
    const messageChanged = prevMessageRef.current !== error.message;
    const remedyChanged = prevRemedyRef.current !== error.remedy;
    // Capture pre-change texts before the prev refs advance.
    if (!prevBusyRef.current && busy) {
      busyStartRef.current = { message: prevMessageRef.current, remedy: prevRemedyRef.current };
    }
    if (remedyChanged) prevRemedyRef.current = error.remedy;
    if (messageChanged) {
      prevMessageRef.current = error.message;
      // A new message's wait derives from its own deadline — never a fresh full
      // restart.
    }
    // A retry settling back onto the same message re-announces via the busy true→false
    // edge — one announcement either way.
    const busyEnded = prevBusyRef.current && !busy;
    prevBusyRef.current = busy;
    if (Platform.OS === 'web') {
      // Web: changed texts speak through the alert block; only the identical busy-ended
      // repeat announces via the polite region.
      const start = busyStartRef.current;
      if (busyEnded && start && start.message === error.message && start.remedy === error.remedy)
        announce(error.message);
    } else if (messageChanged || busyEnded) {
      announce(error.message);
    }
  }, [error, error.message, busy, countdownActive]);
  const waiting = waitSeconds > 0;
  // Suppression keys on the wait's presence, not the derived label, so the server
  // wait-remedy cannot resurrect at expiry.
  const hasServerWait = retryMs !== undefined || retryUntil !== undefined;
  // Wait prose derives from the remaining wait, never the original `retryAfterMs`, so
  // prose and button retire together.
  const waitLabel = waiting
    ? `Wait about ${formatWaitDuration(waitSeconds * 1000)} before trying again.`
    : null;
  // Server wait remedies are suppressed beside the computed wait (which would print the
  // wait twice); specific remedies still render.
  const remedyLink = remedyLinkFor(error);
  // With a link row rendering, `displayRemedy` strips the destination the row already
  // names.
  const shownRemedy = remedyLink && !remedyAction ? displayRemedy(error) : error.remedy;
  const showRemedy =
    shownRemedy !== undefined && !(hasServerWait && shownRemedy.startsWith('Wait '));
  // A new error/remedy retires a previous opener failure; keyed on primitives, not the
  // per-render `remedyLink` object.
  const remedyFailureKey = `${remedyLink?.url ?? ''}\n${error.message}`;
  const [prevRemedyFailureKey, setPrevRemedyFailureKey] = React.useState(remedyFailureKey);
  if (remedyFailureKey !== prevRemedyFailureKey) {
    setPrevRemedyFailureKey(remedyFailureKey);
    setRemedyOpenFailed(false);
  }
  // The key change bumps the press epoch and frees the in-flight latch for the new
  // remedy.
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
       the web live region — and NOT on the whole container: the wait */}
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
                  // Stale settlement (error replaced or unmounted mid-open): drop it
                  // whole.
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
          // Tabular figures while counting down so the button does not change width per
          // tick.
          labelTabular={waitSeconds > 0}
          accessibilityLabel={retryAccessibilityLabel}
          onPress={onRetry}
          // Paused wins over busy for the spinner: a paused read is not working.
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
 * The one pair of credential headlines, identical on every tab: disconnected and
 * rejected both use the calm `NoKeyState`, never a danger `ErrorState`.
 */
export const NO_KEY_HEADLINES = {
  disconnected: 'No account connected',
  invalid: 'That key was rejected',
} as const;

/**
 * The one "no key connected" state, identical on every tab: left-aligned bordered card,
 * glyph disc, headline, copy, one primary action and at most one secondary.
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
   * A string renders as callout copy; a node renders as given (the combined
   * `ManagementGate` lists each capability separately).
   */
  copy?: React.ReactNode;
  primaryAction: React.ReactNode;
  secondaryAction?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  return (
    <Surface level="base" padding={theme.spacing.lg} style={style}>
      <StateIconDisc icon={icon} />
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
 * Attach a capture ref to the first `Text` descendant (walking wrappers, fragments and
 * arrays) so expanding a disclosure moves focus to real text, not a plain `View`.
 * Chains any existing ref; unchanged when there is no direct `Text`.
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
 * A "Why this matters" expander: one quiet 44pt row, chevron rotates, children render
 * only while open, and expanding moves focus into the revealed content. `aria-expanded`
 * is mirrored on web.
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
  // Track the last rotation target: first run and unchanged targets settle directly, so
  // mount and theme flips schedule no no-op animation; motion tokens read via ref.
  const prevTargetRef = React.useRef<number | null>(null);
  const themeRef = useThemeRef(theme);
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
  }, [open, openAngle, reduceMotion, rotation, themeRef]);
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));
  // On closed→open, move focus into the revealed content: web focuses the wrapper
  // (`tabIndex={-1}`), Android announces the title (its focus move is a stub), iOS
  // focuses the first `Text` descendant, falling back to announcing the title.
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
      // No direct `Text` captured (text inside a child component): announce the title
      // rather than focusing the plain wrapper, which is a silent no-op.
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
            // Pressed takes the hover fill rather than an opacity dim, which dropped
            // label contrast.
            backgroundColor: pressed || hovered ? theme.colors.surfacePressed : 'transparent',
          },
          // Inset focus ring (`outlineOffset: -2`) so the full-width row's ring is
          // never clipped by an overflow-hidden host.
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
         per-instance Android font load for an expander that renders by */}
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
  // No `flex: 1`: inside an auto-height `Section` it would resolve to zero height and
  // the message would vanish.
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
