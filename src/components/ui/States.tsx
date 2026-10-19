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
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text as RNText,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import type { ApiError } from '../../lib/api/errors';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
  type GatedCapability,
} from '../../lib/api/capabilities';
import { formatLastUpdated, formatRelative } from '../../lib/format/dates';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Button } from './Button';
import { Surface } from './GlassSurface';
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
  const reduceMotion = useReduceMotion();
  const opacity = useSharedValue(0.55);

  React.useEffect(() => {
    if (reduceMotion) {
      opacity.value = 0.55;
      return;
    }
    opacity.value = withRepeat(
      withSequence(withTiming(0.9, { duration: 750 }), withTiming(0.55, { duration: 750 })),
      -1,
      false
    );
  }, [opacity, reduceMotion]);

  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  return (
    <AnimatedView
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        {
          width: width ?? '100%',
          height,
          borderRadius: radius ?? theme.radius.xs,
          backgroundColor: theme.colors.skeleton,
        },
        animatedStyle,
        style,
      ]}
    />
  );
}

/** A stack of skeleton lines matching a list row's proportions. */
export function SkeletonList({ rows = 6, style }: { rows?: number; style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  return (
    <View style={[{ gap: theme.spacing.sm }, style]} accessibilityLabel="Loading" accessible>
      {Array.from({ length: rows }).map((_, i) => (
        <View key={i} style={styles.skeletonRow}>
          <Skeleton width={44} height={44} radius={theme.radius.sm} />
          <View style={styles.skeletonText}>
            <Skeleton width="55%" height={13} />
            <Skeleton width="35%" height={11} style={{ marginTop: 8 }} />
          </View>
          <Skeleton width={56} height={13} />
        </View>
      ))}
    </View>
  );
}

/** Matches the shape of a stat block. */
export function SkeletonStats({ count = 3 }: { count?: number }) {
  const theme = useTheme();
  return (
    <View style={[styles.skeletonStats, { gap: theme.spacing.lg }]}>
      {Array.from({ length: count }).map((_, i) => (
        <View key={i} style={styles.skeletonStat}>
          <Skeleton width={56} height={10} />
          <Skeleton width={84} height={26} style={{ marginTop: 10 }} />
        </View>
      ))}
    </View>
  );
}

/** A block-approximating skeleton for a chart area. */
export function SkeletonChart({ height = 180 }: { height?: number }) {
  const theme = useTheme();
  return <Skeleton height={height} radius={theme.radius.md} />;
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

  // Indeterminate sweep. Under Reduce Motion the sweep is dropped entirely and
  // the rule simply sits there at full width — §6.8 is explicit that reduced
  // motion is not "turn everything off", but an indeterminate sweep is exactly
  // the moving thing that setting is asking us not to do.
  const sweep = useSharedValue(0);
  React.useEffect(() => {
    if (reduceMotion) {
      sweep.value = 1;
      return;
    }
    sweep.value = withRepeat(
      withSequence(withTiming(1, { duration: 700, easing: Easing.inOut(Easing.cubic) }), 0),
      -1,
      false
    );
  }, [sweep, reduceMotion]);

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
 * The one-line freshness notice. Exactly one line, never a card and never a
 * modal — it goes under the screen title, or above the content when it is
 * reporting a failure.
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
        numberOfLines={1}
        accessibilityRole={tone === 'danger' || tone === 'warning' ? 'alert' : undefined}
      >
        {`${text}${suffix}`}
      </Text>
    </View>
  );
}

/**
 * A footnote-sized inline text action: "Retry" beside the sentence it belongs
 * to, the docs link inside the gated card. Shared so the two are the *same*
 * control — an accent label, a pressed state, and a 44 pt effective target
 * (the 13 pt `hitSlop` makes up the difference between the 18 pt line box and
 * the house minimum). A bare `Text onPress` has none of the three.
 */
function InlineLink({
  label,
  onPress,
  role = 'button',
}: {
  label: string;
  onPress: () => void;
  /** `link` for a target outside the app, `button` for an in-app action. */
  role?: 'button' | 'link';
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={role}
      accessibilityLabel={label}
      hitSlop={13}
      style={({ pressed }) => (pressed ? styles.pressed : null)}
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
    <View
      style={[styles.noticeRow, { gap: theme.spacing.sm }, style]}
      accessible
      accessibilityRole="alert"
      accessibilityLabel={onRetry ? `${label}. ${retryLabel} available` : label}
    >
      <Text variant="caption" tone="warning" numberOfLines={1} style={styles.noticeText}>
        {label}
      </Text>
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
  style,
}: {
  tone: 'warning' | 'info' | 'danger';
  title: string;
  body: string;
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
    <Surface level="base" padding={theme.spacing.md} style={[{ gap: theme.spacing.xs }, style]}>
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
        { paddingVertical: compact ? theme.spacing.xxl : theme.spacing.huge },
        style,
      ]}
    >
      {icon ? (
        <View style={{ marginBottom: theme.spacing.md }}>
          {/* 28px is the spec'd size, not the Icon default — the empty state is
              one of the two places in the app where the glyph is a structural
              part of the composition rather than decoration on a control. */}
          <Icon name={icon} size={STATE_ICON_SIZE} tone="tertiary" />
        </View>
      ) : null}
      <Text variant="headline" center>
        {title}
      </Text>
      {body ? (
        <Text
          variant="callout"
          tone="secondary"
          center
          style={{ marginTop: theme.spacing.sm, maxWidth: 320 }}
        >
          {body}
        </Text>
      ) : null}
      {action ? <View style={{ marginTop: theme.spacing.xl }}>{action}</View> : null}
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
  compact = false,
  fill = false,
  style,
}: {
  error: ApiError;
  onRetry?: () => void;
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
      <Text variant="headline" center tone="danger">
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
        <Button label="Try again" onPress={onRetry} style={{ marginTop: theme.spacing.xl }} />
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
          onPress={() => {
            void Linking.openURL(MANAGEMENT_KEYS_DOCS_URL).catch(() => {});
          }}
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

/* --------------------------------------------------------------- screen -- */

export interface ScreenProps {
  children: React.ReactNode;
  /** Enables the scroll container. Off for screens that own their own list. */
  scroll?: boolean;
  onRefresh?: () => void;
  refreshing?: boolean;
  /**
   * The `RefreshControl`'s title — §6.9 requires it to state the data's age
   * ("Updated 3m ago"), so the screen that owns the freshness stamp passes its
   * own `formatLastUpdated` result here. Left unset rather than defaulted: a
   * component that hardcodes the string cannot know how old the data is, and
   * "Updated just now" printed next to a three-hour-old cache is worse than no
   * title at all.
   */
  refreshTitle?: string;
  contentStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * The standard screen body: safe-area insets, the app's gutter, bottom padding
 * that clears the tab bar, and pull-to-refresh when there is something to
 * refresh.
 *
 * Safe-area top inset is *not* applied here — the navigation header owns the
 * top of the screen and has already reserved it.
 */
export function Screen({
  children,
  scroll = true,
  onRefresh,
  refreshing = false,
  refreshTitle,
  contentStyle,
  testID,
}: ScreenProps) {
  const theme = useTheme();
  const pad = { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.huge };

  if (!scroll) {
    return (
      <View testID={testID} style={[styles.flex, { backgroundColor: theme.chart.plane }]}>
        {children}
      </View>
    );
  }

  return (
    <View style={[styles.flex, { backgroundColor: theme.chart.plane }]}>
      <ScrollView
        testID={testID}
        // `chart.plane`, not `colors.background`: §6.4 names the plane a chart
        // sits on as its own role. The two are the same value in both themes
        // today, so nothing moves — but the token is where a surface change has
        // to land, and a screen whose chart ground can only be reached through
        // the UI palette is one refactor away from drifting.
        style={[styles.flex, { backgroundColor: theme.chart.plane }]}
        contentContainerStyle={[pad, { gap: theme.spacing.xl }, contentStyle]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        refreshControl={
          onRefresh ? (
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              // `textTertiary`, never the accent — §6.9 says so explicitly: a
              // brand-bright spinner on a refresh the user already triggered reads
              // as an error state.
              tintColor={theme.colors.textTertiary}
              colors={[theme.colors.accent]}
              progressBackgroundColor={theme.colors.surfaceElevated}
              title={refreshTitle}
            />
          ) : undefined
        }
      >
        {children}
      </ScrollView>
      {/*
        §6.9's "refresh with data on screen": a 2 px accent rule at the top edge
        and no blocking UI. It goes *outside* the ScrollView so it is pinned to
        the screen rather than scrolling away with the content, and it is
        rendered for a programmatic refresh (interval, foreground, invalidation)
        as well as a pulled one — which is the case the spec's row is about,
        because a background refetch has no gesture of its own to show progress
        from. The `RefreshControl`'s own spinner is the pull gesture's
        affordance and stays where it is.
      */}
      {refreshing ? <RefreshLine /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  noticeHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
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
  pressed: { opacity: 0.6 },
  // §6.9: "a full-width explanatory card". Two actions side by side on a 320pt
  // phone is 150pt each, which the Button label layer already ellipsizes; a
  // column would be safer and is what a narrow phone really wants.
  gateActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, alignItems: 'center' },
});
