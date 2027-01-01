/**
 * Data-display primitives for numbers-heavy screens.
 *
 * A figure and its unit render as one typographic object, a delta always
 * carries a direction word or arrow (never colour alone), and a meter
 * renders no track at all for "no cap" — an empty track reads as broken.
 */

import React, { useEffect } from 'react';
import {
  I18nManager,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import * as Clipboard from 'expo-clipboard';

import { CONSUMPTION_WARNING_LEVEL } from '../../lib/analytics/summary';
import { type Theme } from '../../theme/tokens';
import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import {
  formatExact,
  formatMoney,
  formatPercent,
  NO_SPEND_CAP_LABEL,
} from '../../lib/format/numbers';
import { IconButton } from './Button';
import { Icon, RowCheck } from './Icon';
import { Text, type TextTone } from './Text';
import { announce } from './States';
import { useDisplayFontScale } from './useDisplayFontScale';
import {
  CLIPBOARD_AUTOCLEAR_CLAIM,
  clearCopiedSecretNow,
  rememberCopiedText,
} from '../../lib/storage/clipboardSecret';
import { useCredentialStore } from '../../state/credential';

/** Web-only `aria-hidden` spread (evaluated per render, not at import). */
function webHiddenProps(): Record<string, unknown> | null {
  return Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null;
}

/** Token line height scaled by font scale, for reserved text slots. */
function scaledLineHeight(lineHeight: number, fontScale: number): number {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return lineHeight * scale;
}

/**
 * Invisible layout placeholder (hidden from assistive tech). Two uses:
 * `Stat`'s empty delta slot (caption height so the detail below aligns)
 * and its detail-less slot (the full reserved detail block).
 */
function HiddenSlot({ lines, minHeight }: { lines: number; minHeight?: number }) {
  return (
    <Text
      variant="caption"
      tone="tertiary"
      numberOfLines={lines}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...webHiddenProps()}
      style={{ marginTop: 2, opacity: 0, ...(minHeight !== undefined ? { minHeight } : null) }}
    >
      {' '}
    </Text>
  );
}

export interface StatProps {
  label: string;
  value: string;
  /** Rendered small under the value — a unit, a window, a caveat. */
  detail?: string;
  tone?: TextTone;
  /** Tabular figures for values aligned in a column. Off by default. */
  tabular?: boolean;
  /** Percentage change vs a previous period. Omit entirely when unknown. */
  delta?: number | null;
  /** Whether a rising value is good. Spend rising is not. */
  higherIsBetter?: boolean;
  /** Colour treatment for `delta`. `neutral` for volume (see `Delta`). */
  deltaTone?: DeltaTone;
  align?: 'left' | 'center' | 'right';
  style?: StyleProp<ViewStyle>;
  /** Reserve an empty delta slot so grid details align. */
  reserveDeltaSlot?: boolean;
  /**
   * Reserve the two-line label height so grid tiles' values align when a
   * label wraps at large font scales. Grid contexts only.
   */
  reserveLabelLines?: boolean;
  /** Reserve the two-line value height so grid tiles' details align. */
  reserveValueLines?: boolean;
  /** Reserve the detail block when no `detail` is given (grid contexts). */
  reserveDetailSlot?: boolean;
  /** Detail line cap (default 2; raise for long caveats). */
  detailLines?: number;
}

export function Stat(props: StatProps) {
  // Only reserving stats subscribe to fontScale; the rest never pay for it.
  if (props.reserveLabelLines || props.reserveValueLines || props.reserveDetailSlot) {
    return <StatWithFontScale {...props} />;
  }
  return <StatBody {...props} fontScale={undefined} />;
}

function StatWithFontScale(props: StatProps) {
  const fontScale = useDisplayFontScale();
  return <StatBody {...props} fontScale={fontScale} />;
}

function StatBody({
  label,
  value,
  detail,
  tone = 'primary',
  tabular,
  delta,
  higherIsBetter = true,
  deltaTone,
  align = 'left',
  style,
  reserveDeltaSlot = false,
  reserveLabelLines = false,
  reserveValueLines = false,
  reserveDetailSlot = false,
  detailLines = 2,
  fontScale,
}: StatProps & { fontScale: number | undefined }) {
  const theme = useTheme();
  // Reserves are fontScale-scaled: real text lines scale with Dynamic Type,
  // so an unscaled reserve stops reserving exactly where labels wrap.
  const reservedLabelHeight =
    reserveLabelLines && fontScale !== undefined
      ? scaledLineHeight(theme.type.overline.lineHeight, fontScale) * 2
      : undefined;
  const reservedValueHeight =
    reserveValueLines && fontScale !== undefined
      ? scaledLineHeight(theme.type.title2.lineHeight, fontScale) * 2
      : undefined;
  const reservedDetailHeight =
    reserveDetailSlot && fontScale !== undefined
      ? scaledLineHeight(theme.type.caption.lineHeight, fontScale) * detailLines
      : undefined;
  return (
    <View
      style={[
        { alignItems: align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center' },
        style,
      ]}
    >
      <Text
        variant="overline"
        tone="tertiary"
        numberOfLines={2}
        style={reservedLabelHeight !== undefined ? { minHeight: reservedLabelHeight } : undefined}
      >
        {label}
      </Text>
      {/* Two lines, never shrunk to fit: one size for every tile, and the
          full value stays reachable via the label's own text. */}
      <Text
        variant="title2"
        tone={tone}
        tabular={tabular}
        numberOfLines={2}
        style={[
          { marginTop: 6, textAlign: align },
          reservedValueHeight !== undefined ? { minHeight: reservedValueHeight } : null,
        ]}
      >
        {value}
      </Text>
      {delta !== undefined && delta !== null ? (
        <Delta ratio={delta} higherIsBetter={higherIsBetter} tone={deltaTone} />
      ) : reserveDeltaSlot ? (
        <HiddenSlot lines={1} />
      ) : null}
      {detail ? (
        <Text
          variant="caption"
          tone="tertiary"
          numberOfLines={detailLines}
          style={[
            { marginTop: 2 },
            reservedDetailHeight !== undefined ? { minHeight: reservedDetailHeight } : null,
          ]}
        >
          {detail}
        </Text>
      ) : reserveDetailSlot ? (
        <HiddenSlot lines={detailLines} minHeight={reservedDetailHeight} />
      ) : null}
    </View>
  );
}

/** How a `Delta` is coloured. `semantic` judges the change; `neutral` states it. */
export type DeltaTone = 'semantic' | 'neutral';

/**
 * Change vs a comparison period. Colour is paired with an arrow and sign
 * so meaning survives greyscale. `neutral` is for volume (requests,
 * tokens): growth there is a fact, not a verdict.
 */
export function Delta({
  ratio,
  higherIsBetter = true,
  tone = 'semantic',
  size = 'caption',
}: {
  ratio: number;
  /** Judged by `tone="semantic"`; ignored by `tone="neutral"`. */
  higherIsBetter?: boolean;
  tone?: DeltaTone;
  size?: 'caption' | 'captionStrong';
}) {
  const theme = useTheme();
  if (!Number.isFinite(ratio)) {
    return (
      <Text variant={size} tone="tertiary" accessibilityLabel="Comparison unavailable">
        —
      </Text>
    );
  }

  const rising = ratio > 0;
  const flat = Math.abs(ratio) < 0.001;
  const good = flat ? null : rising === higherIsBetter;
  const color =
    tone === 'neutral' || good === null
      ? theme.colors.textTertiary
      : good
        ? theme.colors.success
        : theme.colors.danger;
  const arrow = flat ? '→' : rising ? '↑' : '↓';
  // A flat arrow beside a precise nonzero percent contradicts itself; name
  // the sub-0.1% band instead. Exact zero keeps the formatter's "0%".
  const percentText = flat && ratio !== 0 ? '<0.1%' : formatPercent(Math.abs(ratio));

  return (
    <Text
      variant={size}
      style={{ color, marginTop: 2 }}
      accessibilityLabel={`${arrow} ${percentText} versus the previous period`}
    >
      {arrow} {percentText}
    </Text>
  );
}

export interface ProgressMeterProps {
  /**
   * Fraction of a cap, nominally 0..1. Above 1 is an overage: the fill
   * clamps at the cap and a ticked overflow segment marks the excess.
   * Below 0 clamps to an empty fill.
   */
  value: number | null;
  /**
   * The true ratio when over the cap (e.g. 1.024). Takes precedence over
   * `value` for the readout and overflow segment.
   */
  unclampedRatio?: number;
  tone?: 'accent' | 'success' | 'warning' | 'danger';
  height?: number;
  /** Renders above the track, e.g. "38% of a $50 cap". */
  caption?: string;
  /** Announced name for the track. Defaults to the caption, else "Progress". */
  accessibilityLabel?: string;
  /**
   * Only meaningful when `value` is null/non-finite: asserts there genuinely
   * is no cap (`NO_SPEND_CAP_LABEL`). Without it, null renders as
   * unavailable ("—"), never as a confident no-cap claim.
   */
  noLimit?: boolean;
  /**
   * Animate the fill between refreshes (default `true`). `false` renders
   * the identical static geometry with no Reanimated at all, for per-row
   * list meters.
   */
  animate?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * The tone for a fraction of a cap — one rule for every screen.
 * `null`/non-finite (no cap, or unknown) is neutral, never alarming.
 */
export function consumptionTone(used: number | null): 'accent' | 'warning' | 'danger' {
  if (used === null || !Number.isFinite(used)) return 'accent';
  if (used > 1 || used >= 0.95) return 'danger';
  if (used >= CONSUMPTION_WARNING_LEVEL) return 'warning';
  return 'accent';
}

type MeterTone = NonNullable<ProgressMeterProps['tone']>;

function meterFillColor(theme: Theme, tone: MeterTone): string {
  return tone === 'accent'
    ? theme.colors.accent
    : tone === 'success'
      ? theme.colors.success
      : tone === 'warning'
        ? theme.colors.warning
        : theme.colors.danger;
}

interface MeasuredMeterProps {
  /** The fill's share of the track, 0..1 (see `ProgressMeter`). */
  fillFraction: number;
  /** The capped fraction, for the `progressbar` value. */
  clamped: number;
  /** Reserved overflow share past the cap; 0 at or below it. */
  overflowShare: number;
  /** True percentage from the unclamped ratio, caption and label alike. */
  percent: string;
  name: string;
  tone: MeterTone;
  height: number;
  caption?: string;
  style?: StyleProp<ViewStyle>;
}

export function ProgressMeter({
  value,
  unclampedRatio,
  tone = 'accent',
  height = 6,
  caption,
  accessibilityLabel,
  noLimit = false,
  animate = true,
  style,
}: ProgressMeterProps) {
  // Branch between component types (not below hooks) so the no-track and
  // static branches never allocate Reanimated: uncapped/unmeasured rows
  // are the common case in lists, and crossing branches remounts seeded at
  // the then-current fraction, so no entrance sweep appears.
  const effective = unclampedRatio ?? value;
  const measuredValue =
    typeof effective === 'number' && Number.isFinite(effective) ? effective : null;

  const name = accessibilityLabel ?? caption ?? 'Progress';

  if (measuredValue === null) {
    return <StaticProgressMeter caption={caption} name={name} noLimit={noLimit} style={style} />;
  }

  const clamped = Math.max(0, Math.min(1, measuredValue));
  // Overflow share is floored/capped so a small overage shows and a huge
  // one still reads as a meter; the exact figure is in caption and label.
  const overflowShare = measuredValue > 1 ? Math.min(0.35, Math.max(0.08, measuredValue - 1)) : 0;
  const fillFraction = clamped * (1 - overflowShare);
  const percent = formatPercent(measuredValue <= 0 ? 0 : measuredValue, { decimals: 0 });

  const measuredProps: MeasuredMeterProps = {
    fillFraction,
    clamped,
    overflowShare,
    percent,
    name,
    tone,
    height,
    caption,
    style,
  };
  return animate ? (
    <AnimatedProgressMeter {...measuredProps} />
  ) : (
    <StaticMeasuredProgressMeter {...measuredProps} />
  );
}

/** The no-cap/unmeasured statement: no track, no animation hooks. */
function StaticProgressMeter({
  caption,
  name,
  noLimit,
  style,
}: {
  caption?: string;
  name: string;
  noLimit: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  // Avoid repeating the phrase when the name already is it.
  const statementLabel = !noLimit
    ? `${name}: unavailable`
    : name === NO_SPEND_CAP_LABEL
      ? name
      : `${name}: ${NO_SPEND_CAP_LABEL}`;
  return (
    <View
      accessible
      accessibilityLabel={statementLabel}
      style={[caption ? styles.meterCaption : null, style]}
    >
      {caption ? (
        <Text variant="caption" tone="tertiary" numberOfLines={2} style={styles.meterCaptionText}>
          {caption}
        </Text>
      ) : null}
      <Text variant="caption" tone="secondary" tabular numberOfLines={2}>
        {noLimit ? NO_SPEND_CAP_LABEL : '—'}
      </Text>
    </View>
  );
}

/** Caption + percent row above a measured track; hidden from AT (the track carries both). */
function MeterCaptionRow({ caption, percent }: { caption?: string; percent: string }) {
  if (!caption) return null;
  return (
    <View
      style={styles.meterCaption}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...webHiddenProps()}
    >
      <Text variant="caption" tone="tertiary" numberOfLines={2} style={styles.meterCaptionText}>
        {caption}
      </Text>
      <Text variant="caption" tone="secondary" tabular numberOfLines={1}>
        {percent}
      </Text>
    </View>
  );
}

/** Ticked segment past the cap, at the logical end edge (left in RTL). */
function OverflowSegment({
  share,
  fill,
  trackColor,
}: {
  share: number;
  fill: string;
  trackColor: string;
}) {
  const isRTL = I18nManager.isRTL;
  return (
    <View
      testID="progress-overflow"
      style={{
        position: 'absolute',
        ...(isRTL ? { left: 0 } : { right: 0 }),
        top: 0,
        bottom: 0,
        width: `${share * 100}%`,
        backgroundColor: fill,
        flexDirection: 'row',
        justifyContent: 'space-evenly',
        overflow: 'hidden',
      }}
    >
      {[0, 1, 2].map((tick) => (
        <View key={tick} style={{ width: 2, height: '100%', backgroundColor: trackColor }} />
      ))}
    </View>
  );
}

/** Plain full-width fill scaled from the start edge by `fillFraction`. */
function StaticMeterFill({
  fillFraction,
  fill,
  height,
}: {
  fillFraction: number;
  fill: string;
  height: number;
}) {
  return (
    <View
      testID="progress-fill"
      style={{
        width: '100%',
        height: '100%',
        borderRadius: height / 2,
        backgroundColor: fill,
        transformOrigin: I18nManager.isRTL ? 'right center' : 'left center',
        transform: [{ scaleX: fillFraction }],
      }}
    />
  );
}

/** The `progressbar` track: accessible name/value plus fill and overflow children. */
function MeterTrack({
  clamped,
  overflowShare,
  percent,
  name,
  height,
  fill,
  trackColor,
  children,
}: {
  clamped: number;
  overflowShare: number;
  percent: string;
  name: string;
  height: number;
  fill: string;
  trackColor: string;
  children: React.ReactNode;
}) {
  const over = overflowShare > 0;
  const valueText = over ? `${name}: ${percent} used, over the limit` : `${name}, ${percent}`;
  const now = Math.round(clamped * 100);
  return (
    <View
      testID="progress-track"
      accessible
      style={[styles.track, { height, borderRadius: height / 2, backgroundColor: trackColor }]}
      accessibilityRole="progressbar"
      accessibilityLabel={over ? valueText : name}
      accessibilityValue={{ min: 0, max: 100, now, text: valueText }}
      {...(Platform.OS === 'web'
        ? ({
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': now,
            'aria-valuetext': valueText,
          } as Record<string, unknown>)
        : null)}
    >
      {children}
      {over ? <OverflowSegment share={overflowShare} fill={fill} trackColor={trackColor} /> : null}
    </View>
  );
}

/** Measured meter without animation: identical geometry, plain fill. */
function StaticMeasuredProgressMeter({
  fillFraction,
  clamped,
  overflowShare,
  percent,
  name,
  tone,
  height,
  caption,
  style,
}: MeasuredMeterProps) {
  const theme = useTheme();
  const fill = meterFillColor(theme, tone);
  return (
    <View style={style}>
      <MeterCaptionRow caption={caption} percent={percent} />
      <MeterTrack
        clamped={clamped}
        overflowShare={overflowShare}
        percent={percent}
        name={name}
        height={height}
        fill={fill}
        trackColor={theme.colors.track}
      >
        <StaticMeterFill fillFraction={fillFraction} fill={fill} height={height} />
      </MeterTrack>
    </View>
  );
}

/**
 * Measured meter with an animated fill. Mounted only for a real fraction,
 * so its Reanimated hooks are paid solely by meters that animate. Once a
 * timing settles, the fill swaps to a plain `View` (no retained animated
 * node/GPU layer); a new target reopens the animated fill.
 */
function AnimatedProgressMeter({
  fillFraction,
  clamped,
  overflowShare,
  percent,
  name,
  tone,
  height,
  caption,
  style,
}: MeasuredMeterProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const fill = meterFillColor(theme, tone);

  // Seeded at the current fraction (no entrance sweep on mount); later
  // changes time to the new fraction. `scaleX` on a static full-width box,
  // never width %, so the track never relayouts per frame.
  const fillProgress = useSharedValue(fillFraction);
  const [settledFraction, setSettledFraction] = React.useState(fillFraction);
  const fillSettled = reduceMotion || settledFraction === fillFraction;
  const prevFillRef = React.useRef<number | null>(null);
  useEffect(() => {
    if (prevFillRef.current === fillFraction) return;
    const first = prevFillRef.current === null;
    prevFillRef.current = fillFraction;
    if (first || reduceMotion) {
      fillProgress.value = fillFraction;
      scheduleOnRN(setSettledFraction, fillFraction);
      return;
    }
    // Only a genuine finish settles; a cancelled/superseded timing must
    // not settle the new target behind its back.
    const onAnimationFinished = (finished?: boolean) => {
      if (finished) scheduleOnRN(setSettledFraction, fillFraction);
    };
    fillProgress.value = withTiming(
      fillFraction,
      {
        duration: theme.motion.duration.base,
        easing: easeOut(theme),
      },
      onAnimationFinished
    );
  }, [fillFraction, reduceMotion, fillProgress, theme]);
  const fillStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: fillProgress.value }],
  }));

  return (
    <View style={style}>
      <MeterCaptionRow caption={caption} percent={percent} />
      <MeterTrack
        clamped={clamped}
        overflowShare={overflowShare}
        percent={percent}
        name={name}
        height={height}
        fill={fill}
        trackColor={theme.colors.track}
      >
        {fillSettled ? (
          <StaticMeterFill fillFraction={fillFraction} fill={fill} height={height} />
        ) : (
          <Animated.View
            testID="progress-fill"
            style={[
              {
                width: '100%',
                height: '100%',
                borderRadius: height / 2,
                backgroundColor: fill,
                transformOrigin: I18nManager.isRTL ? 'right center' : 'left center',
              },
              fillStyle,
            ]}
          />
        )}
      </MeterTrack>
    </View>
  );
}

/**
 * A small status pill. Not interactive unless `onPress` is given.
 * `management` is the neutral treatment for the MANAGEMENT tier label:
 * it names a credential class, it is not a warning.
 */
export function Chip({
  label,
  tone = 'neutral',
  onPress,
  selected,
  disabled = false,
  accessibilityLabel,
  style,
}: {
  label: string;
  /** Spoken name when the visible `label` is too terse alone. Defaults to `label`. */
  accessibilityLabel?: string;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'management';
  onPress?: () => void;
  /**
   * Toggle-chip selected state (pressable only). When set — even to
   * `false` — the chip is a toggle: `checkbox` role, announced
   * selected/checked, with a check glyph and a reserved slot so toggling
   * never resizes the pill. Omit for a plain button chip.
   */
  selected?: boolean;
  /** Pressable only: disabled chips announce it and ink from the disabled tokens. */
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const map: Record<string, { bg: string; fg: string }> = {
    neutral: { bg: theme.colors.surfacePressed, fg: theme.colors.textSecondary },
    accent: { bg: theme.colors.accentSubtle, fg: theme.colors.accent },
    success: { bg: theme.colors.successSubtle, fg: theme.colors.success },
    warning: { bg: theme.colors.warningSubtle, fg: theme.colors.warning },
    danger: { bg: theme.colors.dangerSubtle, fg: theme.colors.danger },
    info: { bg: theme.colors.infoSubtle, fg: theme.colors.info },
    management: { bg: theme.colors.surfacePressed, fg: theme.colors.textSecondary },
  };
  // Pressed/hover fill per tone — a fill wash, never opacity. Each token is
  // verified ≥4.5:1 against its unchanged label colour in both themes.
  const pressedBgMap: Record<string, string> = {
    neutral: theme.colors.track,
    accent: theme.colors.selectedSubtle,
    success: theme.colors.surfacePressed,
    warning: theme.colors.surfacePressed,
    danger: theme.colors.surfacePressed,
    info: theme.colors.surfacePressed,
    management: theme.colors.track,
  };
  const base = map[tone] ?? map.neutral!;
  const c = disabled ? { bg: theme.colors.surfacePressed, fg: theme.colors.textDisabled } : base;
  const isToggle = selected !== undefined;
  const showCheck = isToggle && selected && Boolean(onPress);
  // Only a pressable toggle reserves the check slot (transparent 11pt
  // placeholder when unselected), so selecting it never grows the pill.
  const reserveCheckSlot = isToggle && Boolean(onPress);
  // The pill owns its haptic and press handling; the pressable path renders
  // the pill via children-as-function so `{pressed, hovered}` reaches only
  // the pill, not a re-execution of this whole primitive.
  const handlePress = React.useCallback(() => {
    if (disabled) return;
    void haptics.selection();
    onPress?.();
  }, [disabled, onPress]);

  const renderPill = (backgroundColor: string) => (
    <View
      style={[
        styles.chip,
        {
          borderRadius: theme.radius.pill,
          backgroundColor,
          // Toggle chips reserve the hairline border in both states.
          ...(reserveCheckSlot
            ? {
                borderWidth: theme.hairline,
                borderColor: showCheck ? c.fg : 'transparent',
              }
            : null),
          // Pressable chips sit centered in their 44pt-minimum target box.
          ...(onPress ? { alignSelf: 'center' as const } : null),
        },
      ]}
    >
      {reserveCheckSlot ? (
        showCheck ? (
          <RowCheck size={11} color={c.fg} />
        ) : (
          // Transparent check-sized placeholder: layout, not content.
          <View
            testID="chip-check-placeholder"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...webHiddenProps()}
            style={{ width: 11, height: 11 }}
          />
        )
      ) : null}
      <Text variant="micro" style={{ color: c.fg, flexShrink: 1, minWidth: 0 }}>
        {label}
      </Text>
    </View>
  );

  if (!onPress) return renderPill(c.bg);
  // 44pt minimum target: native uses vertical hitSlop only (sideways slop
  // would overlap neighbours); web ignores hitSlop, so it gets a real
  // `minHeight: 44` box with the pill centered and no slop.
  const isWeb = Platform.OS === 'web';
  const chipHeight = theme.type.micro.lineHeight + theme.spacing.xs * 2;
  const verticalSlop = Math.max(0, Math.ceil((44 - chipHeight) / 2));
  return (
    <Pressable
      onPress={handlePress}
      disabled={disabled}
      accessibilityRole={isToggle ? 'checkbox' : 'button'}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{
        selected: selected ?? false,
        disabled,
        // `checked` for every toggle: TalkBack reads it for the checkbox
        // class, where `selected` alone does not announce as checked.
        ...(isToggle ? { checked: selected } : null),
      }}
      {...(Platform.OS === 'web' && isToggle
        ? ({
            'aria-checked': !!selected,
            // Web Space scrolls instead of toggling a checkbox-role div,
            // so wire it by hand (ignore key repeat). Enter activates
            // natively and must not be handled here (double-toggle).
            onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
              if (e.key === ' ' && !disabled && !e.repeat) {
                e.preventDefault?.();
                handlePress();
              }
            },
          } as Record<string, unknown>)
        : null)}
      hitSlop={isWeb ? 0 : { top: verticalSlop, bottom: verticalSlop, left: 0, right: 0 }}
      style={({ focused }: { pressed: boolean; hovered?: boolean; focused?: boolean }) => [
        {
          minWidth: 44,
          alignItems: 'center',
          ...(isWeb ? { minHeight: 44, justifyContent: 'center' as const } : null),
        },
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
              borderRadius: theme.radius.pill,
            }
          : null,
        style,
      ]}
    >
      {({ pressed, hovered }: { pressed: boolean; hovered?: boolean; focused?: boolean }) =>
        renderPill(
          !disabled && (pressed || hovered) ? (pressedBgMap[tone] ?? pressedBgMap.neutral!) : c.bg
        )
      }
    </Pressable>
  );
}

/** A card that navigates. One row, one destination, one obvious tap target. */
export function PressableCard({
  children,
  onPress,
  style,
  accessibilityLabel,
  accessibilityHint,
  disabled = false,
  testID,
}: {
  children: React.ReactNode;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /** A card that cannot be opened must not look or behave like one. */
  disabled?: boolean;
  testID?: string;
}) {
  const theme = useTheme();
  return (
    <Pressable
      testID={testID}
      onPress={() => {
        if (disabled) return;
        void haptics.selection();
        onPress?.();
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        {
          borderRadius: theme.radius.md,
          backgroundColor: theme.colors.surface,
          borderWidth: theme.hairline,
          borderColor: theme.colors.border,
          ...theme.elevation.card,
        },
        pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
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
      {children}
    </Pressable>
  );
}

/**
 * The single honest wording for the clipboard auto-clear every copy claims:
 * the registry clears 60s after a copy while the app stays open (a later
 * foreground sweep clears an expired registration), and keyboard history
 * may still retain a copy. Visible text and announcements share it.
 */
export const CLIPBOARD_AUTO_CLEAR_CLAIM = `${CLIPBOARD_AUTOCLEAR_CLAIM} if the app stays open; keyboard history may retain it`;

/**
 * A headline money figure with its unit set apart.
 * Used at the top of Overview and Credits, where the number is the point.
 */
export function MoneyDisplay({
  amount,
  caption,
}: {
  /** `null` renders as a dash. A figure nobody reported is not "$0.00". */
  amount: number | null;
  caption?: string;
}) {
  const theme = useTheme();
  const fontScale = useDisplayFontScale();
  const isWeb = Platform.OS === 'web';
  const [showExact, setShowExact] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = React.useRef(false);
  // Real caption's wrapped line count (capped at two), measured below; the
  // copied confirmation may grow the slot once instead of being reserved.
  const [captionLines, setCaptionLines] = React.useState(1);
  // Layout effect: the mounted flag must clear synchronously on unmount,
  // before any pending clipboard promise continuation can announce.
  React.useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const canInspect = amount !== null && Number.isFinite(amount);
  const compactText = formatMoney(amount);
  const exactText = formatExact(amount, { compact: false });
  const toggleDiffers = canInspect && compactText !== exactText;
  const displayedText = showExact ? exactText : compactText;
  const copiedMessage = `Copied exact amount — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`;
  const failedMessage = 'Copy failed — the clipboard refused the copy';
  const copyExact = React.useCallback(() => {
    if (amount === null) return;
    const formatted = formatExact(amount, { compact: false });
    // Capture liveness at press time: a continuation landing after unmount
    // or a credential swap must not announce (or leave the figure
    // pasteable) over the replacement screen.
    const pressEpoch = useCredentialStore.getState().epoch;
    const isLive = () => mountedRef.current && useCredentialStore.getState().epoch === pressEpoch;
    const scheduleSlotRestore = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        setCopied(false);
        setFailed(false);
      }, 2200);
    };
    void Clipboard.setStringAsync(formatted)
      .then((ok) => {
        if (ok === false) throw new Error('refused');
        // Always register for auto-clear — the figure is on the clipboard
        // now — but never earn a persisted web comparator.
        rememberCopiedText(formatted, { persistComparator: false });
        if (useCredentialStore.getState().epoch !== pressEpoch) {
          // Account changed mid-write: clear it now, not a minute later
          // under the new account.
          void clearCopiedSecretNow();
          return;
        }
        if (!mountedRef.current) return;
        setFailed(false);
        setCopied(true);
        void haptics.success();
        announce(copiedMessage);
        scheduleSlotRestore();
      })
      .catch(() => {
        if (!isLive()) return;
        setCopied(false);
        setFailed(true);
        void haptics.warning();
        announce(failedMessage);
        scheduleSlotRestore();
      });
  }, [amount, copiedMessage, failedMessage]);
  // One activation per platform: toggle when formats differ; on web (no
  // long-press/custom actions) activation copies when there is nothing to
  // toggle. Native keeps long-press/accessibility-action for the copy.
  // No hand-wired key handler: RNW's button activation already fires
  // `onPress` once per Enter/Space, so one more would double-fire.
  const activateFigure = React.useCallback(() => {
    if (toggleDiffers) {
      announce(showExact ? compactText : exactText);
      setShowExact((v) => !v);
    } else if (isWeb) {
      copyExact();
    }
  }, [toggleDiffers, isWeb, copyExact, showExact, compactText, exactText]);
  const slotLines = caption ? Math.min(captionLines, 2) : 0;
  const slotMinHeight = slotLines * scaledLineHeight(theme.type.caption.lineHeight, fontScale);
  const slotText = copied ? copiedMessage : failed ? failedMessage : caption;
  const showSlot = Boolean(caption) || copied || failed;
  return (
    <View>
      <View style={styles.moneyFigureRow}>
        <Pressable
          disabled={!canInspect}
          style={({
            pressed,
            hovered,
            focused,
          }: {
            pressed: boolean;
            hovered?: boolean;
            focused?: boolean;
          }) => [
            // Fill wash, never opacity; hover takes the same wash on web.
            (pressed || hovered) && canInspect
              ? {
                  backgroundColor: theme.colors.surfacePressed,
                  borderRadius: theme.radius.sm,
                }
              : null,
            focused && canInspect
              ? {
                  outlineColor: theme.colors.accent,
                  outlineWidth: 2,
                  outlineStyle: 'solid' as const,
                }
              : null,
          ]}
          accessibilityRole={canInspect ? 'button' : undefined}
          // Label is always the string on screen (label-in-name). On web,
          // where RNW drops `accessibilityHint`, the label also carries the
          // activation's purpose (copy, or toggle direction).
          accessibilityLabel={
            canInspect
              ? isWeb && toggleDiffers
                ? `${displayedText}, show ${showExact ? 'compact' : 'exact'} amount`
                : isWeb && !toggleDiffers
                  ? `${displayedText}, copy exact amount`
                  : displayedText
              : undefined
          }
          accessibilityHint={
            !isWeb && canInspect
              ? toggleDiffers
                ? `Activate to show ${showExact ? 'compact' : 'exact'} amount. Long press to copy exact amount`
                : 'Long press to copy exact amount'
              : undefined
          }
          accessibilityActions={
            canInspect ? [{ name: 'copyExact', label: 'Copy exact amount' }] : undefined
          }
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'copyExact') copyExact();
          }}
          onPress={activateFigure}
          onLongPress={copyExact}
        >
          <Text variant="display">{displayedText}</Text>
        </Pressable>
        {/* Web copy affordance: long-press and custom accessibility actions
            do not exist in react-native-web, so web gets a real button. */}
        {isWeb && canInspect ? (
          <IconButton
            label="Copy exact amount"
            onPress={copyExact}
            testID="money-display-copy-exact"
          >
            <Icon name="copy" size={18} tone="secondary" />
          </IconButton>
        ) : null}
      </View>
      {showSlot ? (
        <View
          testID="money-display-caption-slot"
          style={[styles.moneyCaptionSlot, { marginTop: 2, minHeight: slotMinHeight }]}
        >
          {slotText ? (
            <Text variant="caption" tone="tertiary">
              {slotText}
            </Text>
          ) : null}
          {/* Hidden measurer for the caption only: absolute (adds no
              height) but constrained to the slot width so `onTextLayout`
              reports the wrapped line count the reserve is sized from. */}
          {caption ? (
            <Text
              variant="caption"
              tone="tertiary"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              {...webHiddenProps()}
              style={{ position: 'absolute', left: 0, right: 0, top: 0, opacity: 0 }}
              onTextLayout={(event) => {
                const lines = event.nativeEvent.lines.length;
                if (lines > 0) setCaptionLines((prev) => (prev === lines ? prev : lines));
              }}
            >
              {caption}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * One heading voice per section: title (header role) plus an optional
 * right-aligned scope token and action. The bottom margin is owned here
 * because several call sites render the header in an ungapped container,
 * where it is the only space before the content.
 */
export function SectionHeader({
  title,
  scope,
  spokenScope,
  action,
  style,
  titleRef,
}: {
  title: string;
  /** Right-aligned scope token, e.g. `30D`. */
  scope?: string;
  /**
   * The scope in words for the accessible name when the visible token is a
   * code a screen reader would spell out (`30D` → "Last 30 days").
   */
  spokenScope?: string;
  action?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Ref to the title `Text`, so a screen can move AT focus to the heading. */
  titleRef?: React.Ref<React.ComponentRef<typeof Text>>;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.sectionHeader, { marginBottom: theme.spacing.sm }, style]}>
      <Text
        ref={titleRef}
        variant="overline"
        tone="tertiary"
        accessibilityRole="header"
        accessibilityLabel={(spokenScope ?? scope) ? `${title}, ${spokenScope ?? scope}` : title}
        style={styles.sectionTitle}
      >
        {title}
      </Text>
      <View style={styles.sectionHeaderRight}>
        {scope ? (
          <Text
            variant="overline"
            tone="tertiary"
            tabular
            numberOfLines={1}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...webHiddenProps()}
          >
            {scope}
          </Text>
        ) : null}
        {action}
      </View>
    </View>
  );
}

/** Wraps a group of children in the app's standard content padding. */
export function Section({
  children,
  style,
  gap,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  gap?: number;
}) {
  const theme = useTheme();
  return <View style={[{ gap: gap ?? theme.spacing.md }, style]}>{children}</View>;
}

const styles = StyleSheet.create({
  meterCaption: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  meterCaptionText: { flexShrink: 1, marginEnd: 8 },
  track: { overflow: 'hidden', width: '100%' },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 8,
    paddingVertical: 4,
    alignSelf: 'flex-start',
    // With the label's shrink styles, a long label wraps inside the pill
    // instead of overflowing its card or truncating.
    maxWidth: '100%',
  },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 1,
    minWidth: 0,
  },
  sectionTitle: { flexShrink: 1 },
  moneyFigureRow: { flexDirection: 'row', alignItems: 'center' },
  // Stretched full-width so the hidden measurer wraps at the real width.
  moneyCaptionSlot: { alignSelf: 'stretch' },
});
