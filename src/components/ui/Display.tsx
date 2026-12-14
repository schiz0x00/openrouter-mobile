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
import { scheduleOnRN } from 'react-native-worklets';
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
import { IconButton } from './Button';
import { Icon, RowCheck } from './Icon';
import { Text, type TextTone } from './Text';
import { announce } from './States';
import { useDisplayFontScale } from './useDisplayFontScale';
import { clearCopiedSecretNow, rememberCopiedText } from '../../lib/storage/clipboardSecret';
import { useCredentialStore } from '../../state/credential';

/**
 * Re-exported for existing importers of this module; the canonical
 * definition lives in `lib/format/numbers` (`NO_SPEND_CAP_LABEL`) so the
 * wording has exactly one home shared with `components/keys/keyForm`.
 */
export { NO_SPEND_CAP_LABEL };

/**
 * A token line height scaled by the user's font scale, for *reserved slots*
 * that stand in for real text (`Stat` label/detail reserves, the
 * `MoneyDisplay` caption slot). RN scales a `Text` line box with
 * `fontScale` but never scales a dp style value, so a raw token height
 * reserves a 1x slot for a 2x line — exactly the stagger/shift the slot
 * exists to prevent. Same rule as the exported `useScaledLineHeight` hook
 * in `States` (the `PreviousWindowNote` precedent); this pure form stays
 * local because `StatBody` receives its scale as a prop, so the hook runs
 * once in the `Stat` wrapper rather than per leaf. The shared
 * subscription itself lives in `useDisplayFontScale.ts` — a leaf module,
 * so `States` can consume it without a `Display <-> States` cycle.
 */
function scaledLineHeight(lineHeight: number, fontScale: number): number {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return lineHeight * scale;
}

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
  /**
   * Reserve the full two-line label height (opt-in, grid/trio contexts
   * only). The label allows two lines, so at Dynamic Type ≥1.3x a label
   * like "Cost per request" wraps in a half-width cell while "Reasoning
   * share" fits one line — pushing one tile's value a line below its
   * sibling. Reserving two lines here aligns the values; off by default
   * because a standalone stat has no sibling to align with and the second
   * line would be dead height on every 1x render.
   */
  reserveLabelLines?: boolean;
  /**
   * Reserve the full two-line value height (opt-in, grid/trio contexts
   * only). The value allows two lines, so at Dynamic Type ≥1.3x a long
   * money value wraps in one tile while its sibling fits one line —
   * pushing that tile's detail a line below its siblings. Reserving two
   * `title2` lines here aligns the details; off by default because a
   * standalone stat has no sibling to align with and the second line
   * would be dead height on every 1x render.
   */
  reserveValueLines?: boolean;
  /**
   * Reserve the detail block when no `detail` is given — and hold real
   * details to the same reserved height — so a detail-less tile in a grid
   * does not end a caption line above its siblings (only `Reasoning`
   * carries a detail in the Overview grid; Requests/Tokens/Cost usually
   * carry none). Opt-in for the same reason as `reserveLabelLines`.
   */
  reserveDetailSlot?: boolean;
  /** Detail line cap (default 2; raise for long caveats). */
  detailLines?: number;
}

export function Stat(props: StatProps) {
  // Only a stat that reserves a label/value/detail block reads
  // `fontScale` at all, so the subscription lives in the reserved branch
  // component: most stats never subscribe, and the ones that do read the
  // shared primitive snapshot (see `useDisplayFontScale`) instead of a
  // fresh window-dimensions object per resize.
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
  // Reserved-block heights, fontScale-scaled (see `scaledLineHeight`): the
  // real overline/caption lines scale with Dynamic Type, so the reserves
  // must too or they stop reserving anything at exactly the sizes (≥1.3x)
  // where labels start wrapping unevenly.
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
          style={[
            { marginTop: 2 },
            // Grid contexts reserve the same detail block whether or not
            // this tile has a detail, so one-line details sit in the same
            // block a detail-less sibling reserves invisibly below.
            reservedDetailHeight !== undefined ? { minHeight: reservedDetailHeight } : null,
          ]}
        >
          {detail}
        </Text>
      ) : reserveDetailSlot ? (
        // Invisible detail placeholder, same variant/margin/reserved
        // height as a real detail (the `reserveDeltaSlot` precedent
        // above): layout, not content, so hidden from AT.
        <Text
          variant="caption"
          tone="tertiary"
          numberOfLines={detailLines}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
          style={{ marginTop: 2, opacity: 0, minHeight: reservedDetailHeight }}
        >
          {' '}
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
      <Text variant={size} tone="tertiary" accessibilityLabel="Comparison unavailable">
        —
      </Text>
    );
  }

  const rising = ratio > 0;
  const flat = Math.abs(ratio) < 0.001;
  const good = flat ? null : rising === higherIsBetter;
  const color = tone === 'neutral' ? theme.colors.textTertiary : deltaColor(theme, good);
  const arrow = flat ? '→' : rising ? '↑' : '↓';
  // A flat arrow beside a precise nonzero percent ("→ 0.09%") contradicts
  // itself: the arrow asserts no change, the figure asserts some. Name the
  // sub-0.1% band honestly instead — exact zero keeps the formatter's "0%",
  // which is a true claim, where "<0.1%" for it would not be.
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
  /**
   * Animate the fill between refreshes (default `true`). `false` renders
   * the identical static geometry with no Reanimated at all — no shared
   * value, animated style or effect — for per-row list meters, where a
   * screenful of rows each paying the animation allocation is pure waste
   * on the low-end Android this targets. Detail/overview meters keep the
   * default animation.
   */
  animate?: boolean;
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
  animate = true,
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
  const percent = formatPercent(measuredValue <= 0 ? 0 : measuredValue, { decimals: 0 });

  // The `animate={false}` branch is taken between component types exactly
  // like the no-cap branch above: the static measured meter never mounts
  // the animated component, so a per-row list meter allocates no shared
  // value, animated style or animation effect at all.
  if (!animate) {
    return (
      <StaticMeasuredProgressMeter
        fillFraction={fillFraction}
        clamped={clamped}
        overflowShare={overflowShare}
        percent={percent}
        name={name}
        tone={tone}
        height={height}
        caption={caption}
        style={style}
      />
    );
  }

  return (
    <AnimatedProgressMeter
      fillFraction={fillFraction}
      clamped={clamped}
      overflowShare={overflowShare}
      percent={percent}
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
 * The measured meter without animation (`animate={false}`): identical
 * geometry to `AnimatedProgressMeter` — caption row, track, fill and (past
 * the cap) the ticked overflow segment — but the fill is a plain `View`
 * carrying its final `scaleX` directly, so a refresh lands instantly with
 * no shared value, animated style or effect allocated. This is the branch
 * per-row list meters take; the only hook it pays is the theme context
 * every meter already reads.
 */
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
}: {
  /** The fill's share of the track, 0..1 (see `ProgressMeter`). */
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
  const fill =
    tone === 'accent'
      ? theme.colors.accent
      : tone === 'success'
        ? theme.colors.success
        : tone === 'warning'
          ? theme.colors.warning
          : theme.colors.danger;
  const over = overflowShare > 0;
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
        <View
          testID="progress-fill"
          style={{
            width: '100%',
            height: '100%',
            borderRadius: height / 2,
            backgroundColor: fill,
            // Grow from the start edge: left in LTR, right in RTL, so the
            // scaled fill always anchors where the meter starts filling.
            transformOrigin: isRTL ? 'right center' : 'left center',
            transform: [{ scaleX: fillFraction }],
          }}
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
  // Settled = the timing to this exact target finished (set only from the
  // `withTiming` completion callback below), or no animation is running at
  // all: the first mount seeds the shared value at its fraction with no
  // sweep, so the initial state is already that fraction, and Reduce Motion
  // snaps straight to it. A settled meter renders the plain static fill
  // (see `StaticMeasuredProgressMeter`) and keeps no `Animated.View` — its
  // native node and full-width GPU layer — mounted for the tab's whole
  // life: Overview's meters sit in an always-mounted tab and their
  // fractions only move on poll landings, a new target ≠ `settledFraction`
  // reopening the animated fill (the `RankedBars` settled precedent). The
  // shared value and hooks stay in this component across the swap, so hook
  // order is preserved; both fills are `View`s, only the style differs.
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
    // Completion settles the meter into its plain fill. A cancelled or
    // superseded timing reports `finished: false` and must not settle the
    // new target behind its back, so the flag flips only on a genuine
    // finish, scheduled back onto the JS thread.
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
        {fillSettled ? (
          // Settled: a plain `View` at the final fraction — no animated
          // node or GPU layer retained for the meter's life. Identical
          // geometry to the animated fill below (the static meter's).
          <View
            testID="progress-fill"
            style={{
              width: '100%',
              height: '100%',
              borderRadius: height / 2,
              backgroundColor: fill,
              // Grow from the start edge: left in LTR, right in RTL, so the
              // scaled fill always anchors where the meter starts filling.
              transformOrigin: isRTL ? 'right center' : 'left center',
              transform: [{ scaleX: fillFraction }],
            }}
          />
        ) : (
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
        )}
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
  disabled = false,
  accessibilityLabel,
  style,
}: {
  label: string;
  /**
   * Spoken name for a pressable chip when the visible `label` is too terse
   * to announce alone (the guardrails region toggle: visible `US`, spoken
   * `Data region US`). Defaults to `label`, so existing callers are
   * unchanged; the visible text never changes.
   */
  accessibilityLabel?: string;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'management';
  onPress?: () => void;
  /**
   * Toggle-chip selected state (pressable only). When set — even to
   * `false` — the chip is a toggle: `checkbox` role (multi-select, the
   * guardrails region selector), announced in
   * `accessibilityState.selected`/`checked`, and shown with a check glyph
   * so selection is never tone-colour alone. The check slot (11pt) and the
   * label weight are constant across selected/unselected — an unselected
   * toggle reserves the slot with a transparent placeholder — so toggling
   * a region chip never widens it or pushes/wraps its neighbours. Omit it
   * for a plain button chip. Non-pressable chips are badges and ignore
   * it: they never grow a check slot.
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
  // Per-tone pressed fills. The house rule (`Button`) is a fill wash, never
  // container opacity — at 0.72 opacity every light label tone fell to
  // 2.8–3.5:1, below AA for its 11pt label, and on web `hovered` held that
  // wash indefinitely. A single `surfacePressed` swap cannot carry these
  // tones (neutral/management already sit on it), so each tone steps to
  // its own stronger fill, verified against its unchanged label colour in
  // BOTH themes (light is the binding theme):
  //   accent   → `selectedSubtle`   4.62:1 on `accent` (the one-step-
  //              stronger accent wash the tokens already pin at ≥4.5)
  //   success  → `surfacePressed`    4.68:1 on `success`
  //   warning  → `surfacePressed`    5.12:1 on `warning`
  //   danger   → `surfacePressed`    4.91:1 on `danger`
  //   info     → `surfacePressed`    4.94:1 on `info`
  //   neutral/management → `track`  6.09:1 light / 5.30:1 dark on
  //              `textSecondary` (one step beyond their `surfacePressed`
  //              base in each theme).
  // Semantic tones take the neutral pressed ground: their label colour
  // keeps the hue, and no stronger same-hue wash token exists that still
  // clears 4.5:1 in light (`track` fails success/danger/info there).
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
  // Only a pressable toggle reserves the check slot: an unselected one
  // renders a transparent 11pt placeholder where the check will land, so
  // selecting it swaps glyph-for-placeholder at identical width instead
  // of growing the pill and pushing/wrapping its neighbours in a dense
  // region row. Static badges (and plain button chips, which never show
  // a check) render no slot and do not grow.
  const reserveCheckSlot = isToggle && Boolean(onPress);
  // The pressed/hover wash lands on this pill `View`, which the outer
  // `Pressable` style callback cannot reach — so on the pressable path the
  // pill is rendered by the `Pressable`'s children-as-function below, where
  // the callback's `{pressed, hovered}` state reaches only the children
  // subtree instead of re-executing this whole primitive (theme/palette
  // maps, check glyph, label) on every press-in/out and hover. Hover reads
  // the same fill as press (`Button` parity) — verified ≥4.5:1 above, so
  // holding it on web hover is safe in a way the old opacity wash never was.
  // The primitive owns its haptic (the `ToggleRow` contract): a chip is a
  // checkbox toggle or a button, and callers must not add their own.
  // Both the tap path and the web Space path below route through here.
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
          // Toggle chips reserve the hairline border in both states (transparent
          // when unselected), so the selected outline never grows the pill either.
          ...(reserveCheckSlot
            ? {
                borderWidth: theme.hairline,
                borderColor: showCheck ? c.fg : 'transparent',
              }
            : null),
          // Pressable chips sit centered in their 44pt-minimum target box
          // (below); a bare minWidth would leave the pill left-aligned with
          // the invisible extension on one side only.
          ...(onPress ? { alignSelf: 'center' as const } : null),
        },
      ]}
    >
      {reserveCheckSlot ? (
        showCheck ? (
          <RowCheck size={11} color={c.fg} />
        ) : (
          // Transparent check-sized placeholder (see `reserveCheckSlot`):
          // layout, not content, so hidden from AT.
          <View
            testID="chip-check-placeholder"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...(Platform.OS === 'web'
              ? ({ 'aria-hidden': true } as Record<string, unknown>)
              : null)}
            style={{ width: 11, height: 11 }}
          />
        )
      ) : null}
      <Text
        variant="micro"
        style={{
          color: c.fg,
          // Shrinkable within the pill's `maxWidth: '100%'` so a long label
          // wraps inside its card — the pill grows in height — instead of
          // truncating its tail value at large Dynamic Type; short labels
          // are unaffected. Constant weight in both toggle states (the
          // `micro` variant's), so selection never widens the label.
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {label}
      </Text>
    </View>
  );

  if (!onPress) return renderPill(c.bg);
  // The visual pill stays ~22pt; the touch target reaches the 44pt house
  // minimum differently per platform. Native: vertical hitSlop alone
  // (horizontal stays 0 — sideways slop would overlap the neighbouring
  // chip in a dense wrap row). Web: react-native-web's Pressable has no
  // hitSlop handling at all, so the slop-only target was a real ~22px box
  // (the guardrails region selector shipped exactly that); web instead
  // gets a real `minHeight: 44` box on the `Pressable` with the pill
  // centred in it (`FilterPill`/`Button` precedent) and no slop.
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
        // `checked` for every toggle chip: Android TalkBack reads
        // `isChecked`/`isCheckable` for the checkbox class, while
        // `selected` alone maps only to `isSelected`. Harmless on
        // iOS/web (web already carries `aria-checked` below).
        ...(isToggle ? { checked: selected } : null),
      }}
      {...(Platform.OS === 'web' && isToggle
        ? ({
            'aria-checked': !!selected,
            // RNW renders the toggle chip as a div with a checkbox
            // role: Enter activates it natively, but Space scrolls the page
            // instead of toggling (finding #52), so Space is wired by hand
            // exactly as `ToggleRow` does for its switch. Key repeat is
            // ignored so holding Space toggles once, not strobo-scopically.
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
        // No opacity wash here, pressed or hovered (`Button` house rule):
        // the fill change lands on the pill itself via the children
        // function below. Web adds the real box (see the `isWeb` note above).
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
 * the clipboard registry compare-then-clears the clipboard 60s after a copy,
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
  // Caption-slot reservation (below): only the real caption's wrapped line
  // count is reserved (capped at two lines), measured by one hidden
  // measurer when a caption exists. The copied confirmation is allowed to
  // grow the slot once on copy — reserving its ~129 characters permanently
  // left a dead void under every hero.
  const [captionLines, setCaptionLines] = React.useState(1);
  // Layout effect, deliberately: the mounted flag must clear
  // synchronously on unmount. A passive cleanup is flushed on React's
  // schedule, which a pending clipboard promise's microtask continuation
  // can beat — announcing success over the replacement screen.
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
  // One string for the visible caption and the announcement, built from the
  // shared auto-clear claim: the two can never diverge again (the caption
  // previously omitted both caveats the announcement is supposed to carry).
  const copiedMessage = `Copied exact amount — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`;
  // Visible on failure, not announce-only: a sighted user whose copy was
  // refused sees the caption unchanged and reasonably concludes the amount
  // was copied, then pastes whatever the clipboard already held. Same
  // sentence for the ear and the eye, as on the success path.
  const failedMessage = 'Copy failed — the clipboard refused the copy';
  const copyExact = React.useCallback(() => {
    if (amount === null) return;
    const formatted = formatExact(amount, { compact: false });
    // Capture liveness at press time: the clipboard write is async (on web
    // it can pend), and a continuation landing after unmount or a credential
    // swap must not announce success over the replacement screen — or, on
    // an epoch change, leave the previous account's figure pasteable after
    // a wipe already reported clean.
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
        // Always register for auto-clear coverage — the figure *is* on the
        // clipboard now, mounted or not — but an amount never earns a
        // persisted web comparator (see `rememberCopiedText`).
        rememberCopiedText(formatted, { persistComparator: false });
        if (useCredentialStore.getState().epoch !== pressEpoch) {
          // The account changed while the write was in flight: clear the
          // just-written figure immediately rather than leaving it covered
          // for a fresh minute under the new account.
          void clearCopiedSecretNow();
          return;
        }
        if (!mountedRef.current) return;
        setFailed(false);
        setCopied(true);
        // Success haptic on copy *completion* (the primitive owns it):
        // the figure toggle stays silent — not every press here is a
        // completed action worth a notification.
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
  // One activation for the figure on every platform: toggle when the two
  // formats differ; on web, where long-press and custom accessibility
  // actions do not exist in react-native-web, activation copies when
  // there is nothing to toggle. Enter and Space both reach `onPress`
  // exactly once through RNW's button activation (the figure carries the
  // `button` role) — no hand-wired key handler: one on top of RNW's would
  // fire on keydown *and* keyup, toggling twice (net zero) or copying
  // twice. Native keeps toggle-or-nothing here: its copy path is
  // long-press / the custom accessibility action.
  const activateFigure = React.useCallback(() => {
    if (toggleDiffers) {
      // Announce the figure that is about to be on screen (computed from
      // the pre-toggle state): a silent swap left a web AT user — whose
      // label carries the action but whose hint RNW drops — hearing
      // nothing change on activation.
      announce(showExact ? compactText : exactText);
      setShowExact((v) => !v);
    } else if (isWeb) {
      copyExact();
    }
  }, [toggleDiffers, isWeb, copyExact, showExact, compactText, exactText]);
  // The caption slot reserves only the real caption's height (capped at
  // two lines), measured at the slot's real width by the hidden measurer
  // below and scaled by fontScale. The copied confirmation — much longer
  // than any caption — grows the slot once, on the rare copy, instead of
  // reserving its full wrapped height as a permanent void under every
  // hero. The full message still shows: shortening it to fit one line
  // would drop the auto-clear caveat for sighted users. Before the first
  // measurement lands the slot reserves one line.
  const slotLines = caption ? Math.min(captionLines, 2) : 0;
  const slotMinHeight = slotLines * scaledLineHeight(theme.type.caption.lineHeight, fontScale);
  const slotText = copied ? copiedMessage : failed ? failedMessage : caption;
  // No caption and nothing transient to say: no slot at all, rather than
  // an empty reserved band. A non-inspectable figure (`amount=null`) can
  // never copy, so it reserves only a real caption's height.
  const showSlot = Boolean(caption) || copied || failed;
  const measureLines =
    (measure: React.Dispatch<React.SetStateAction<number>>) =>
    (event: { nativeEvent: { lines: unknown[] } }) => {
      const lines = event.nativeEvent.lines.length;
      if (lines > 0) measure((prev) => (prev === lines ? prev : lines));
    };
  const measurerProps = {
    accessibilityElementsHidden: true,
    importantForAccessibility: 'no-hide-descendants' as const,
    ...(isWeb ? ({ 'aria-hidden': true } as Record<string, unknown>) : null),
  };
  const measurerStyle = { position: 'absolute', left: 0, right: 0, top: 0, opacity: 0 } as const;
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
            // Fill wash, never opacity (`Button` house rule): the pressed
            // figure sits on `surfacePressed` for the press itself, and
            // hover takes the same wash on web for parity with siblings
            // (`PressableCard`/`Button`) — a fill, never a layout shift.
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
          // The name is always the string actually on screen (label-in-name):
          // naming the exact figure while compact is displayed made the
          // visible "$12.4K" unmatchable by Voice Control, and naming it
          // while the two formats are identical promised a switch that
          // switches nothing. The web exceptions append the activation's
          // purpose, because RNW drops `accessibilityHint`: the copy action
          // when activation *is* the copy (nothing to toggle), and the
          // toggle direction when the formats differ — without it a web
          // SR/keyboard user hears a bare "$12.4K, button" with no
          // discoverable way to know activation shows the exact amount.
          // The figure stays the label's prefix on both, so label-in-name
          // still holds.
          accessibilityLabel={
            canInspect
              ? isWeb && toggleDiffers
                ? `${displayedText}, show ${showExact ? 'compact' : 'exact'} amount`
                : isWeb && !toggleDiffers
                  ? `${displayedText}, copy exact amount`
                  : displayedText
              : undefined
          }
          // Native hint only: RNW drops `accessibilityHint`, so on web the
          // label above (both cases) and the visible copy button carry
          // the instruction instead of a hint that never reaches anyone.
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
          // No hand-wired Space handler (the `ToggleRow`/`Chip` precedent
          // is for switch/checkbox/radio roles, where Space does not
          // activate): this figure is a `button`, and RNW's PressResponder
          // already activates button-role elements on Space keyup — a
          // custom keydown handler would double-fire every activation.
          onPress={activateFigure}
          onLongPress={copyExact}
        >
          <Text variant="display">{displayedText}</Text>
        </Pressable>
        {/* Web copy affordance: long-press and accessibility actions are
            unimplemented in react-native-web, so without a real button
            the exact-amount copy was unreachable by keyboard/web AT at
            all. IconButton owns its 44pt web box; the copy confirmation
            announces through `announce`, which is web-capable (its
            aria-live region), unlike the dropped hint above. Native
            keeps long-press + custom action and renders no button. */}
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
          {/* One hidden measurer, for the caption only (and only when a
              caption exists — a figure that can never copy has nothing
              else to reserve for): absolute, so it never adds height, but
              constrained to the slot width so `onTextLayout` reports the
              exact wrapped line count the reserve is sized from. The
              copied/failed texts reserve nothing; they grow the slot
              when they appear. */}
          {caption ? (
            <Text
              variant="caption"
              tone="tertiary"
              {...measurerProps}
              style={measurerStyle}
              onTextLayout={measureLines(setCaptionLines)}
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
  spokenScope,
  action,
  style,
  titleRef,
}: {
  title: string;
  /** Right-aligned scope token, e.g. `30D`. */
  scope?: string;
  /**
   * The scope in words for the heading's accessible name only, when the
   * visible token is a code a screen reader would spell out letter by
   * letter (`30D` → "Last 30 days") or a bare count with no noun (`2` →
   * "2 members"). The visible token stays `scope`; heading navigation
   * hears the words. Falls back to `scope` verbatim.
   */
  spokenScope?: string;
  action?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  /**
   * Ref forwarded to the title `Text` (the `header`-role element), so a
   * screen can move accessibility focus to its section heading — e.g.
   * after a pull-to-refresh completes on Overview/Usage. Purpose-built
   * alongside `scope`/`action` rather than a generic ref prop: only the
   * title is a focusable heading stop. `Text` is `forwardRef<RNText>`, so
   * focus can target it directly.
   */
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
    // Never wider than its card: with the label's `flexShrink`/`minWidth: 0`
    // a long label wraps inside the pill (which grows taller) instead of
    // overflowing its card or truncating its tail.
    maxWidth: '100%',
  },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  // `flexShrink` + `minWidth: 0`: the scope token (with its `numberOfLines={1}`
  // above) truncates inside the header at large Dynamic Type instead of
  // pushing off the edge — defence-in-depth, since call sites pass short
  // tokens (`30D`).
  sectionHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 1,
    minWidth: 0,
  },
  sectionTitle: { flexShrink: 1 },
  moneyFigureRow: { flexDirection: 'row', alignItems: 'center' },
  // Stretched full-width so the hidden measurers wrap at the real
  // available width.
  moneyCaptionSlot: { alignSelf: 'stretch' },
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
