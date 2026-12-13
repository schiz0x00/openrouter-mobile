/**
 * Data-display primitives: the pieces a numbers-heavy screen is actually made of.
 *
 * Design rules encoded here rather than left to each screen:
 *   - a figure and its unit are one typographic object, so `$12.40` never
 *     renders with the currency symbol at a different optical weight
 *   - a delta always carries a direction word or arrow, never colour alone
 *   - a meter reserves its track whenever a cap exists, so a card does not
 *     resize when data arrives — but renders no track at all for "no limit",
 *     where an empty track reads as a broken meter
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
import * as Clipboard from 'expo-clipboard';

import { type Theme } from '../../theme/tokens';
import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import {
  formatExact,
  formatMoney,
  formatPercent,
  NO_SPEND_CAP_LABEL,
} from '../../lib/format/numbers';
import { Icon } from './Icon';
import { Text, type TextTone } from './Text';
import { announce } from './States';
import { rememberCopiedSecret } from '../../lib/storage/clipboardSecret';

/**
 * Re-exported for existing importers of this module; the canonical
 * definition lives in `lib/format/numbers` (`NO_SPEND_CAP_LABEL`) so the
 * wording has exactly one home shared with `components/keys/keyForm`.
 */
export { NO_SPEND_CAP_LABEL };

export interface StatProps {
  label: string;
  value: string;
  /** Rendered small under the value — a unit, a window, a caveat. */
  detail?: string;
  tone?: TextTone;
  /**
   * Tabular figures for values that sit in a column beside other values.
   * Opt-in per instance: §6.5 keeps the stat-tile value proportional by
   * default, and a grid that needs aligned digits asks for them here.
   */
  tabular?: boolean;
  /** Percentage change vs a previous period. Omit entirely when unknown. */
  delta?: number | null;
  /** Whether a rising value is good. Spend rising is not. */
  higherIsBetter?: boolean;
  /** Colour treatment for `delta`. `neutral` for volume (see `Delta`). */
  deltaTone?: DeltaTone;
  align?: 'left' | 'center' | 'right';
  style?: StyleProp<ViewStyle>;
  /** Reserve an empty delta slot so grid details align (#14). */
  reserveDeltaSlot?: boolean;
  /** Detail line cap (default 2; raise for long caveats). */
  detailLines?: number;
}

export function Stat({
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
  detailLines = 2,
}: StatProps) {
  return (
    <View
      style={[
        { alignItems: align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center' },
        style,
      ]}
    >
      <Text variant="overline" tone="tertiary" numberOfLines={2}>
        {label}
      </Text>
      {/* Two lines, never shrunk to fit: `adjustsFontSizeToFit` made
          neighbouring tiles render the same figure at different sizes, which
          reads as a broken grid, and at large Dynamic Type sizes a value
          that has shrunk to 70% is a value nobody can read. Wrapping to a
          second line keeps one size for every tile; the card grows instead.
          The accessible label still carries the full value. */}
      {/* No `accessibilityLabel` here on purpose: the overline, the value and
          the detail are three consecutive children and VoiceOver already
          reads them in order. Composing them again into the value's own label
          made every stat announce its caption twice. */}
      <Text
        variant="title2"
        tone={tone}
        tabular={tabular}
        numberOfLines={2}
        style={{ marginTop: 6, textAlign: align }}
      >
        {value}
      </Text>
      {delta !== undefined && delta !== null ? (
        <Delta ratio={delta} higherIsBetter={higherIsBetter} tone={deltaTone} />
      ) : reserveDeltaSlot ? (
        // Same caption variant + top margin as `Delta`, so the detail line
        // below lands at the identical offset whether or not a delta
        // exists. Hidden from AT: it is layout, not content.
        <Text
          variant="caption"
          tone="tertiary"
          numberOfLines={1}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
          style={{ marginTop: 2, opacity: 0 }}
        >
          {'\u00A0'}
        </Text>
      ) : null}
      {detail ? (
        <Text
          variant="caption"
          tone="tertiary"
          numberOfLines={detailLines}
          style={{ marginTop: 2 }}
        >
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

/** How a `Delta` is coloured. `semantic` judges the change; `neutral` states it. */
export type DeltaTone = 'semantic' | 'neutral';

/**
 * Change vs a comparison period.
 *
 * Colour is paired with an arrow glyph and a sign, so the meaning survives
 * greyscale and colour-vision deficiency — the two places a red/green pair
 * usually fails.
 *
 * `tone="neutral"` renders in the tertiary text tone with no red/green at
 * all. That is the right treatment for a volume change (requests, tokens):
 * growth there is a fact, not a verdict, and painting every upward volume
 * delta danger-red made a healthy screen read as an error. Semantic colour
 * is reserved for changes that have a direction worth judging (cost per
 * request, spend against a cap).
 */
export function Delta({
  ratio,
  higherIsBetter = true,
  tone = 'semantic',
  size = 'caption',
}: {
  ratio: number;
  /**
   * @deprecated Compat shim. New call sites pass `tone`: `'semantic'` keeps
   * judging by this flag, `'neutral'` never colours by direction. Removal
   * is deferred until every screen has migrated.
   */
  higherIsBetter?: boolean;
  tone?: DeltaTone;
  size?: 'caption' | 'captionStrong';
}) {
  const theme = useTheme();
  if (!Number.isFinite(ratio)) {
    return (
      <Text variant={size} tone="tertiary">
        —
      </Text>
    );
  }

  const rising = ratio > 0;
  const flat = Math.abs(ratio) < 0.001;
  const good = flat ? null : rising === higherIsBetter;
  const color = tone === 'neutral' ? theme.colors.textTertiary : deltaColor(theme, good);
  const arrow = flat ? '→' : rising ? '↑' : '↓';

  return (
    <Text
      variant={size}
      style={{ color, marginTop: 2 }}
      accessibilityLabel={`${arrow} ${formatPercent(Math.abs(ratio))} versus the previous period`}
    >
      {arrow} {formatPercent(Math.abs(ratio))}
    </Text>
  );
}

export interface ProgressMeterProps {
  /**
   * Fraction of a cap, nominally 0..1. A value above 1 is an overage: the
   * fill clamps at the cap and a ticked overflow segment marks the excess
   * (see `unclampedRatio`). Below 0 clamps to an empty fill.
   */
  value: number | null;
  /**
   * The true ratio when over the cap (e.g. 1.024 for $20.48 of $20.00).
   * Takes precedence over `value` for the readout and the overflow segment,
   * so a caller holding the unclamped figure never has to clamp it first
   * and lose the overage. Omit when `value` already carries it.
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
   * unavailable ("—"), never as a confident no-cap claim — null also means
   * unmeasured/$0.
   */
  noLimit?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * The tone a consumption meter uses for a fraction of a cap.
 *
 * One function rather than a copy per screen: Keys, the key detail screen and
 * the Overview each carried their own threshold pair, and they had already
 * drifted — 0.75 on two of them and 0.70 on the third, so the same four-fifths
 * consumed key rendered amber on one screen and neutral on the one next to it.
 * A severity rule that exists in three copies is a rule that will disagree with
 * itself.
 *
 * `null` — no cap, or a cap whose consumption is unknown — is neutral rather
 * than alarming: an unknown quantity is not a nearly-exhausted one.
 */
export function consumptionTone(used: number | null): 'accent' | 'warning' | 'danger' {
  if (used === null || !Number.isFinite(used)) return 'accent';
  // Danger is for an overage or the last 5% before it. Exactly-at-the-cap
  // and over-the-cap now differ by one segment of track (the overflow ticks)
  // rather than by nothing.
  if (used > 1 || used >= 0.95) return 'danger';
  if (used >= 0.75) return 'warning';
  return 'accent';
}

export function ProgressMeter({
  value,
  unclampedRatio,
  tone = 'accent',
  height = 6,
  caption,
  accessibilityLabel,
  noLimit = false,
  style,
}: ProgressMeterProps) {
  // Measured-ness and the clamped geometry are pure arithmetic, computed
  // here with no hooks at all. The branch is then taken *between component
  // types* rather than below hooks: the no-cap/unmeasured statement is a
  // separate static component that never allocates a shared value, an
  // animated style or an animation effect, and only a real fraction mounts
  // the animated inner component. That matters where this runs per row —
  // every Keys row carries a meter, and the uncapped/unmeasured rows are
  // the common case, so paying Reanimated's per-instance cost (and keeping
  // its subscriptions live) for a row that renders no track at all is pure
  // waste on the low-end Android this targets. Hooks order is safe because
  // each branch component calls its own hooks unconditionally; crossing
  // between branches remounts the inner component, which seeds its shared
  // value at the then-current fraction — exactly the no-entrance-sweep
  // mount the animated component documents below.
  const effective = unclampedRatio ?? value;
  const measuredValue =
    typeof effective === 'number' && Number.isFinite(effective) ? effective : null;

  const name = accessibilityLabel ?? caption ?? 'Progress';

  // No cap, or a consumption nobody measured: **no track at all**. An empty
  // grey track beside a "—" reads as a broken or still-loading meter (the
  // uncapped-key card did exactly this), and the warning tone never showed
  // because the fill was 0% wide. The label and `NO_SPEND_CAP_LABEL` carry
  // the whole statement. A NaN ratio is unmeasured too, never rendered as
  // a width.
  if (measuredValue === null) {
    return <StaticProgressMeter caption={caption} name={name} noLimit={noLimit} style={style} />;
  }

  const clamped = Math.max(0, Math.min(1, measuredValue));
  // The overflow segment is a marker past the cap, not a scaled measure: its
  // share is floored so a 2% overage is visible at all and capped so a 3×
  // overage still reads as a meter. The exact figure is in the caption
  // percentage and the accessibility label, both from `effective`.
  const overflowShare = measuredValue > 1 ? Math.min(0.35, Math.max(0.08, measuredValue - 1)) : 0;
  // The fill's share of the track: everything except the overflow segment
  // reserved at the logical end edge. This is the value the animation
  // drives, so crossing the cap animates the fill back as the overflow
  // segment appears.
  const fillFraction = clamped * (1 - overflowShare);

  return (
    <AnimatedProgressMeter
      fillFraction={fillFraction}
      clamped={clamped}
      overflowShare={overflowShare}
      percent={formatPercent(measuredValue <= 0 ? 0 : measuredValue, { decimals: 0 })}
      name={name}
      tone={tone}
      height={height}
      caption={caption}
      style={style}
    />
  );
}

/**
 * The no-cap/unmeasured statement: no track, no animation hooks.
 *
 * Deliberately hook-free beyond what `Text` itself does — this is the
 * branch every uncapped Keys row renders, so it must cost a `View` and two
 * lines of text and nothing else. The accessible name and the
 * `NO_SPEND_CAP_LABEL` / "—" line carry the whole statement (see
 * `ProgressMeter`).
 */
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
  // One grouped announcement, wording converged on `NO_SPEND_CAP_LABEL`:
  // when the name already *is* that phrase (a caller passing it as the
  // meter's label with no caption), repeating it after a colon would
  // announce "No spend cap: No spend cap".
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

/**
 * The measured meter: caption row, track, animated fill and (past the cap)
 * the ticked overflow segment. Mounted only when a real, finite fraction
 * exists, so its Reanimated hooks are paid solely by meters that animate.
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
}: {
  /** The fill's animated share of the track, 0..1 (see `ProgressMeter`). */
  fillFraction: number;
  /** The capped fraction, for the `progressbar` value. */
  clamped: number;
  /** Reserved overflow share past the cap; 0 at or below it. */
  overflowShare: number;
  /** True percentage from the unclamped ratio, caption and label alike. */
  percent: string;
  name: string;
  tone: NonNullable<ProgressMeterProps['tone']>;
  height: number;
  caption?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const fill =
    tone === 'accent'
      ? theme.colors.accent
      : tone === 'success'
        ? theme.colors.success
        : tone === 'warning'
          ? theme.colors.warning
          : theme.colors.danger;
  const over = overflowShare > 0;

  // The fill animates between refreshes instead of jumping: a meter that
  // snaps from 38% to 61% on every poll reads as a glitch next to the chart
  // entrances. Seeded at the current fraction so a first mount renders at
  // its true width (no entrance sweep — cards mount and remount constantly,
  // and a fill that grows from empty on every tab visit is noise, not
  // feedback); later changes `withTiming` to the new fraction over
  // `motion.duration.base`. The fill is a static full-width box scaled by
  // `scaleX` from the start edge — a transform the compositor runs for
  // free — never a width percentage, which would relayout the track on
  // every frame of every meter in a list on every poll. Reduce Motion
  // settles instantly, as everywhere else.
  const fillProgress = useSharedValue(fillFraction);
  const prevFillRef = React.useRef<number | null>(null);
  useEffect(() => {
    if (prevFillRef.current === fillFraction) return;
    const first = prevFillRef.current === null;
    prevFillRef.current = fillFraction;
    if (first || reduceMotion) {
      fillProgress.value = fillFraction;
      return;
    }
    fillProgress.value = withTiming(fillFraction, {
      duration: theme.motion.duration.base,
      easing: easeOut(theme),
    });
  }, [fillFraction, reduceMotion, fillProgress, theme]);
  const fillStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: fillProgress.value }],
  }));
  const isRTL = I18nManager.isRTL;

  return (
    <View style={style}>
      {caption ? (
        <View
          style={styles.meterCaption}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
        >
          <Text variant="caption" tone="tertiary" numberOfLines={2} style={styles.meterCaptionText}>
            {caption}
          </Text>
          <Text variant="caption" tone="secondary" tabular numberOfLines={1}>
            {percent}
          </Text>
        </View>
      ) : null}
      <View
        testID="progress-track"
        accessible
        style={[
          styles.track,
          { height, borderRadius: height / 2, backgroundColor: theme.colors.track },
        ]}
        accessibilityRole="progressbar"
        accessibilityLabel={over ? `${name}: ${percent} used, over the limit` : name}
        accessibilityValue={{
          min: 0,
          max: 100,
          now: Math.round(clamped * 100),
          text: over ? `${name}: ${percent} used, over the limit` : `${name}, ${percent}`,
        }}
        {...(Platform.OS === 'web'
          ? ({
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-valuenow': Math.round(clamped * 100),
              'aria-valuetext': over
                ? `${name}: ${percent} used, over the limit`
                : `${name}, ${percent}`,
            } as Record<string, unknown>)
          : null)}
      >
        <Animated.View
          testID="progress-fill"
          style={[
            {
              width: '100%',
              height: '100%',
              borderRadius: height / 2,
              backgroundColor: fill,
              // Grow from the start edge: left in LTR, right in RTL, so the
              // scaled fill always anchors where the meter starts filling.
              transformOrigin: isRTL ? 'right center' : 'left center',
            },
            fillStyle,
          ]}
        />
        {over ? (
          <View
            testID="progress-overflow"
            style={{
              position: 'absolute',
              // The logical end edge: in RTL the fill starts at the right,
              // so the overflow segment belongs at the left — anchoring it
              // physically right there would overlap the fill it marks past.
              ...(isRTL ? { left: 0 } : { right: 0 }),
              top: 0,
              bottom: 0,
              width: `${overflowShare * 100}%`,
              backgroundColor: fill,
              flexDirection: 'row',
              justifyContent: 'space-evenly',
              overflow: 'hidden',
            }}
          >
            {[0, 1, 2].map((tick) => (
              <View
                key={tick}
                style={{ width: 2, height: '100%', backgroundColor: theme.colors.track }}
              />
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/**
 * A small status pill. Not interactive unless `onPress` is given.
 *
 * Tones sit on the matching semantic subtle fill (W1-1), so a chip is a
 * tinted wash with a same-hue label rather than coloured text on bare
 * ground. `management` is the deliberately neutral treatment for the
 * MANAGEMENT tier label: it names a credential class, it is not a warning,
 * and it must never render in warning amber.
 */
export function Chip({
  label,
  tone = 'neutral',
  onPress,
  selected,
  selectionRole = 'checkbox',
  disabled = false,
  style,
}: {
  label: string;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'management';
  onPress?: () => void;
  /**
   * Toggle-chip selected state (pressable only). When set — even to
   * `false` — the chip is a toggle: `checkbox` role (multi-select, the
   * guardrails region selector) or `radio` (single-select), announced in
   * `accessibilityState.selected`/`checked`, and shown with a check glyph
   * and bold label so selection is never tone-colour alone. Omit it for a
   * plain button chip. Non-pressable chips are badges and ignore it.
   */
  selected?: boolean;
  /** Toggle semantics when `selected` is set. Defaults to `checkbox`. */
  selectionRole?: 'checkbox' | 'radio';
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
  const base = map[tone] ?? map.neutral!;
  const c = disabled ? { bg: theme.colors.surfacePressed, fg: theme.colors.textDisabled } : base;
  const isToggle = selected !== undefined;
  const showCheck = isToggle && selected && Boolean(onPress);

  const body = (
    <View
      style={[
        styles.chip,
        {
          borderRadius: theme.radius.pill,
          backgroundColor: c.bg,
          ...(showCheck ? { borderWidth: theme.hairline, borderColor: c.fg } : null),
          // Pressable chips sit centered in their 44pt-minimum target box
          // (below); a bare minWidth would leave the pill left-aligned with
          // the invisible extension on one side only.
          ...(onPress ? { alignSelf: 'center' as const } : null),
        },
      ]}
    >
      {showCheck ? <Icon name="check" size={11} color={c.fg} /> : null}
      <Text
        variant="micro"
        style={{ color: c.fg, ...(showCheck ? { fontWeight: '700' as const } : null) }}
      >
        {label}
      </Text>
    </View>
  );

  if (!onPress) return body;
  // The visual chip stays ~22pt; the touch target is brought up to the 44pt
  // house minimum vertically with hitSlop alone, so the next caller cannot
  // ship a tappable chip (a guardrail region selector did) below the
  // floor. Horizontal slop stays 0: in a dense wrap row a ~11pt sideways
  // slop overlaps the neighbouring chip in the gap, while the vertical
  // slop is what reaches the 44pt floor the house rule measures.
  const chipHeight = theme.type.micro.lineHeight + theme.spacing.xs * 2;
  const verticalSlop = Math.max(0, Math.ceil((44 - chipHeight) / 2));
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole={isToggle ? selectionRole : 'button'}
      accessibilityLabel={label}
      accessibilityState={{
        selected: selected ?? false,
        disabled,
        ...(isToggle && selectionRole === 'checkbox' ? { checked: selected } : null),
      }}
      {...(Platform.OS === 'web' && isToggle
        ? ({
            'aria-checked': !!selected,
            // RNW renders the toggle chip as a div with a checkbox/radio
            // role: Enter activates it natively, but Space scrolls the page
            // instead of toggling (finding #52), so Space is wired by hand
            // exactly as `ToggleRow` does for its switch. Key repeat is
            // ignored so holding Space toggles once, not strobo-scopically.
            onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
              if (e.key === ' ' && !disabled && !e.repeat) {
                e.preventDefault?.();
                onPress();
              }
            },
          } as Record<string, unknown>)
        : null)}
      hitSlop={{ top: verticalSlop, bottom: verticalSlop, left: 0, right: 0 }}
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        { minWidth: 44, alignItems: 'center' },
        (pressed || hovered) && !disabled ? { opacity: theme.press.opacity } : null,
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
      {body}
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
  /**
   * A card that cannot be opened must not look or behave like one. Callers
   * whose `onPress` is a no-op for some rows (a key with no hash to navigate
   * by) pass this so the control is honest rather than a dead tap.
   */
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
        // Web parity, matching `Button`/`ListRow`: hover reads the press
        // wash, keyboard focus gets an accent outline that consumes no
        // layout (a border change would shift the card's contents).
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
 * The single honest wording for the clipboard auto-clear every copy claims.
 *
 * `rememberCopiedSecret` compare-then-clears the clipboard 60s after a copy,
 * but only while the app stays open to run that timer (a foreground sweep
 * clears an expired registration later), and a keyboard's own clipboard
 * history may still retain a copy after the system clipboard is cleared.
 * Every copied announcement — visible text and assistive-technology
 * announcement alike — must carry both caveats from this one string, so the
 * claim can never be shortened in one place and padded in another.
 */
export const CLIPBOARD_AUTO_CLEAR_CLAIM =
  'the clipboard clears automatically in about a minute if the app stays open; keyboard history may retain it';

/**
 * A headline money figure with its unit set apart.
 * Used at the top of Overview and Credits, where the number is the point.
 */
export function MoneyDisplay({
  amount,
  caption,
  align = 'left',
}: {
  /** `null` renders as a dash. A figure nobody reported is not "$0.00". */
  amount: number | null;
  caption?: string;
  align?: 'left' | 'center';
}) {
  const theme = useTheme();
  const [showExact, setShowExact] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );
  const canInspect = amount !== null && Number.isFinite(amount);
  const compactText = formatMoney(amount);
  const exactText = formatExact(amount, { compact: false });
  const toggleDiffers = canInspect && compactText !== exactText;
  const displayedText = showExact ? exactText : compactText;
  // One string for the visible caption and the announcement, built from the
  // shared auto-clear claim: the two can never diverge again (the caption
  // previously omitted both caveats the announcement is supposed to carry).
  const copiedMessage = `Copied exact amount — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`;
  const copyExact = React.useCallback(() => {
    if (amount === null) return;
    const formatted = formatExact(amount, { compact: false });
    void Clipboard.setStringAsync(formatted)
      .then((ok) => {
        if (ok === false) throw new Error('refused');
        rememberCopiedSecret(formatted);
        setCopied(true);
        announce(copiedMessage);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 2200);
      })
      .catch(() => announce('Copy failed'));
  }, [amount, copiedMessage]);
  return (
    <View style={align === 'center' ? styles.centered : undefined}>
      <Pressable
        disabled={!canInspect}
        style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
          pressed && canInspect ? { opacity: theme.press.opacity } : null,
          focused && canInspect
            ? {
                outlineColor: theme.colors.accent,
                outlineWidth: 2,
                outlineStyle: 'solid' as const,
              }
            : null,
        ]}
        accessibilityRole={canInspect ? 'button' : undefined}
        // The name is always the string actually on screen (label-in-name):
        // naming the exact figure while compact is displayed made the
        // visible "$12.4K" unmatchable by Voice Control, and naming it
        // while the two formats are identical promised a switch that
        // switches nothing.
        accessibilityLabel={canInspect ? displayedText : undefined}
        accessibilityHint={
          canInspect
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
        onPress={() => {
          if (toggleDiffers) setShowExact((v) => !v);
        }}
        onLongPress={copyExact}
      >
        <Text variant="display">{displayedText}</Text>
      </Pressable>
      {copied ? (
        <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
          {copiedMessage}
        </Text>
      ) : caption ? (
        <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
          {caption}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * One heading voice for every section: an overline noun phrase on the left,
 * an optional right-aligned scope token (`30D`, `LAST 7 DAYS`) beside the
 * optional action. The range is stated once, here, instead of being repeated
 * in captions under every widget — and the title carries the `header` role,
 * so heading navigation lands on every section instead of nowhere.
 *
 * The `spacing.sm` bottom margin below is deliberately owned here, not left
 * to callers: most call sites sit in a gapped `Section`, but several render
 * the header in an ungapped `View`/`Surface` (the generation-detail sections,
 * the activity rollup) where it is the only space before the content.
 * Dropping it centrally would collapse those headers onto their content;
 * letting a gapped parent own the space would need every ungapped call site
 * changed in the same pass. Callers that also sit under a uniform list
 * separator (the members roster) compensate locally with a top margin so
 * proximity reads correctly there.
 */
export function SectionHeader({
  title,
  scope,
  action,
  style,
}: {
  title: string;
  /** Right-aligned scope token, e.g. `30D`. */
  scope?: string;
  action?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.sectionHeader, { marginBottom: theme.spacing.sm }, style]}>
      <Text
        variant="overline"
        tone="tertiary"
        accessibilityRole="header"
        accessibilityLabel={scope ? `${title}, ${scope}` : title}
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
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...(Platform.OS === 'web'
              ? ({ 'aria-hidden': true } as Record<string, unknown>)
              : null)}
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
  },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionHeaderRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sectionTitle: { flexShrink: 1 },
  centered: { alignItems: 'center' },
});

/**
 * The colour of a change figure: better, worse, or too small to judge.
 *
 * §6.3: "`success`/`danger` double as delta-up/delta-down **text**", and "never
 * colour alone" — every `Delta` ships an arrow and a signed percentage, so the
 * colour is redundant encoding rather than the only channel.
 *
 * Read from the theme, not from a ramp table beside it. A hand-copied ramp is a
 * second palette that no theme change reaches and every theme change can leave
 * behind; this module used to hold one whose comment described amber and blue
 * values that were never shipped. The semantic tokens themselves clear 4.5:1 on
 * every surface a delta can land on, including `surfacePressed` (dark success
 * 9.21, danger 6.23; light success 4.68, danger 4.91).
 */
function deltaColor(theme: Theme, good: boolean | null): string {
  if (good === null) return theme.colors.textTertiary;
  return good ? theme.colors.success : theme.colors.danger;
}
