/**
 * Loading, empty, error and gated states.
 *
 * A data screen is mostly these, so they get the same care as the data view.
 * The rules:
 *   - a skeleton that matches the *shape* of the content, never a spinner over
 *     a full screen (a spinner tells the user nothing about what is coming)
 *   - an empty state that says what would put data here and offers the action
 *   - an error state that says what went wrong, whether retrying helps, and
 *     gives the retry — never just "Something went wrong"
 *   - a gated state for a capability the current credential does not have,
 *     which is *not* an error and must not look like one
 */

import React from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import type { ApiError } from '../../lib/api/errors';
import { MANAGEMENT_REQUIRED_COPY, type GatedCapability } from '../../lib/api/capabilities';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Button } from './Button';
import { Surface } from './GlassSurface';
import { Text } from './Text';

const AnimatedView = Animated.createAnimatedComponent(View);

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

/** Full-screen initial load, for when there is nothing else on screen yet. */
export function LoadingState({
  label = 'Loading',
  fill = true,
}: {
  label?: string;
  fill?: boolean;
}) {
  const theme = useTheme();
  return (
    <View
      style={[styles.centered, fill ? styles.fill : null]}
      accessibilityLabel={label}
      accessible
    >
      <ActivityIndicator color={theme.colors.accent} />
      <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
        {label}
      </Text>
    </View>
  );
}

/* --------------------------------------------------------------- empty -- */

export function EmptyState({
  title,
  body,
  action,
  compact = false,
  style,
}: {
  title: string;
  body?: string;
  action?: React.ReactNode;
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
        <Button
          label="Try again"
          variant="secondary"
          onPress={onRetry}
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
 * failure, and it must not be styled like one. Where OpenRouter documents that
 * a Management key is required, we say so and link to where one is made.
 */
export function GatedState({
  capability,
  onRequestManagementKey,
  style,
}: {
  /**
   * Typed as the *gated* subset, so a capability no regular key has and no
   * `GatedState` copy exists for is a compile error at the call site rather
   * than a component that renders `null`.
   */
  capability: GatedCapability;
  onRequestManagementKey?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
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
      {onRequestManagementKey ? (
        <Button
          label="Learn how to get one"
          variant="secondary"
          size="sm"
          onPress={onRequestManagementKey}
          style={{ marginTop: theme.spacing.lg, alignSelf: 'flex-start' }}
        />
      ) : null}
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
  contentStyle,
  testID,
}: ScreenProps) {
  const theme = useTheme();
  const pad = { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.huge };

  if (!scroll) {
    return (
      <View testID={testID} style={[styles.flex, { backgroundColor: theme.colors.background }]}>
        {children}
      </View>
    );
  }

  return (
    <ScrollView
      testID={testID}
      style={styles.flex}
      contentContainerStyle={[pad, { gap: theme.spacing.xl }, contentStyle]}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      refreshControl={
        onRefresh ? (
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={theme.colors.textTertiary}
            colors={[theme.colors.accent]}
            progressBackgroundColor={theme.colors.surfaceElevated}
          />
        ) : undefined
      }
    >
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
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
});
