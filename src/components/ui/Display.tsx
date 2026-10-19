/**
 * Data-display primitives: the pieces a numbers-heavy screen is actually made of.
 *
 * Design rules encoded here rather than left to each screen:
 *   - a figure and its unit are one typographic object, so `$12.40` never
 *     renders with the currency symbol at a different optical weight
 *   - a delta always carries a direction word or arrow, never colour alone
 *   - a meter reserves its track even when empty, so a card does not resize
 *     when data arrives
 */

import React from 'react';
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { type Theme } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';
import { formatExact, formatMoney, formatPercent } from '../../lib/format/numbers';
import { Surface } from './GlassSurface';
import { Text, type TextTone } from './Text';

export interface StatProps {
  label: string;
  value: string;
  /** Rendered small under the value — a unit, a window, a caveat. */
  detail?: string;
  tone?: TextTone;
  /** Percentage change vs a previous period. Omit entirely when unknown. */
  delta?: number | null;
  /** Whether a rising value is good. Spend rising is not. */
  higherIsBetter?: boolean;
  align?: 'left' | 'center' | 'right';
  style?: StyleProp<ViewStyle>;
}

export function Stat({
  label,
  value,
  detail,
  tone = 'primary',
  delta,
  higherIsBetter = true,
  align = 'left',
  style,
}: StatProps) {
  return (
    <View
      style={[
        { alignItems: align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center' },
        style,
      ]}
    >
      <Text variant="overline" tone="tertiary" numberOfLines={1}>
        {label}
      </Text>
      {/* `numberOfLines` on every line: a stat is a figure that can be eight
          digits wide ("$1,234,567"), and a column of them has to survive a
          320pt phone without spilling into its neighbour. The accessible
          label still carries the full value. */}
      {/* No `accessibilityLabel` here on purpose: the overline, the value and
          the detail are three consecutive children and VoiceOver already
          reads them in order. Composing them again into the value's own label
          made every stat announce its caption twice. */}
      <Text
        variant="title2"
        tone={tone}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.7}
        style={{ marginTop: 6, textAlign: align }}
      >
        {value}
      </Text>
      {delta !== undefined && delta !== null && (
        <Delta ratio={delta} higherIsBetter={higherIsBetter} />
      )}
      {detail ? (
        <Text variant="caption" tone="tertiary" numberOfLines={2} style={{ marginTop: 2 }}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Change vs a comparison period.
 *
 * Colour is paired with an arrow glyph and a sign, so the meaning survives
 * greyscale and colour-vision deficiency — the two places a red/green pair
 * usually fails.
 */
export function Delta({
  ratio,
  higherIsBetter = true,
  size = 'caption',
}: {
  ratio: number;
  higherIsBetter?: boolean;
  size?: 'caption' | 'captionStrong';
}) {
  const theme = useTheme();
  if (!Number.isFinite(ratio)) {
    return (
      <Text variant="caption" tone="tertiary">
        —
      </Text>
    );
  }

  const rising = ratio > 0;
  const flat = Math.abs(ratio) < 0.001;
  const good = flat ? null : rising === higherIsBetter;
  const color = deltaColor(theme, good);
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
  /** 0..1. Values outside the range are clamped. */
  value: number | null;
  tone?: 'accent' | 'success' | 'warning' | 'danger';
  height?: number;
  /** Renders above the track, e.g. "38% of a $50 cap". */
  caption?: string;
  /** Announced name for the track. Defaults to the caption, else "Progress". */
  accessibilityLabel?: string;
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
  if (used === null) return 'accent';
  if (used >= 0.9) return 'danger';
  if (used >= 0.75) return 'warning';
  return 'accent';
}

export function ProgressMeter({
  value,
  tone = 'accent',
  height = 6,
  caption,
  accessibilityLabel,
  style,
}: ProgressMeterProps) {
  const theme = useTheme();
  const clamped = value === null ? null : Math.max(0, Math.min(1, value));
  const fill =
    tone === 'accent'
      ? theme.colors.accent
      : tone === 'success'
        ? theme.colors.success
        : tone === 'warning'
          ? theme.colors.warning
          : theme.colors.danger;

  return (
    <View style={style}>
      {caption ? (
        <View style={styles.meterCaption}>
          {/* Captions carry two money figures ("$1,234.56 of $2,000"), which is
              the widest text on a 320pt phone. It shrinks and ellipsizes
              rather than pushing the percentage off the edge. */}
          <Text variant="caption" tone="tertiary" numberOfLines={1} style={styles.meterCaptionText}>
            {caption}
          </Text>
          <Text variant="caption" tone="secondary" tabular numberOfLines={1}>
            {clamped === null ? '—' : formatPercent(clamped, { decimals: 0 })}
          </Text>
        </View>
      ) : null}
      <View
        style={[
          styles.track,
          { height, borderRadius: height / 2, backgroundColor: theme.colors.track },
        ]}
        accessibilityRole="progressbar"
        accessibilityLabel={accessibilityLabel ?? caption ?? 'Progress'}
        // Omitted entirely when the value is unavailable. The old code sent
        // `now: 0` for an uncapped key, so VoiceOver announced a confident
        // "0 percent" for a quantity nobody measured — the precise opposite of
        // the rule that a null renders as a dash and never as zero. The hint
        // carries what the omitted value no longer states.
        accessibilityValue={
          clamped === null ? undefined : { min: 0, max: 100, now: Math.round(clamped * 100) }
        }
        accessibilityHint={clamped === null ? 'No limit set' : undefined}
      >
        <View
          style={{
            width: `${(clamped ?? 0) * 100}%`,
            height: '100%',
            borderRadius: height / 2,
            backgroundColor: fill,
          }}
        />
      </View>
    </View>
  );
}

/** A small status pill. Not interactive unless `onPress` is given. */
export function Chip({
  label,
  tone = 'neutral',
  onPress,
  style,
}: {
  label: string;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const map: Record<string, { bg: string; fg: string }> = {
    neutral: { bg: theme.colors.surfacePressed, fg: theme.colors.textSecondary },
    accent: { bg: theme.colors.accentSubtle, fg: theme.colors.accent },
    success: { bg: 'transparent', fg: theme.colors.success },
    warning: { bg: 'transparent', fg: theme.colors.warning },
    danger: { bg: 'transparent', fg: theme.colors.danger },
    info: { bg: 'transparent', fg: theme.colors.info },
  };
  const c = map[tone] ?? map.neutral!;

  const body = (
    <View style={[styles.chip, { borderRadius: theme.radius.pill, backgroundColor: c.bg }]}>
      <Text variant="micro" style={{ color: c.fg }}>
        {label}
      </Text>
    </View>
  );

  if (!onPress) return body;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={style}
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
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      style={({ pressed }) => [
        {
          borderRadius: theme.radius.md,
          backgroundColor: theme.colors.surface,
          borderWidth: theme.hairline,
          borderColor: theme.colors.border,
        },
        pressed ? { backgroundColor: theme.colors.surfacePressed } : null,
        style,
      ]}
    >
      {children}
    </Pressable>
  );
}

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
  return (
    <View style={align === 'center' ? styles.centered : undefined}>
      <Text
        variant="display"
        // The *exact* figure, not the displayed one. Above a thousand the hero
        // is compact (`$1.28K`), which is §6.5's table and is the right width
        // for a 34 pt number — and the one place a figure is allowed to be
        // rounded is the place a screen reader would otherwise be told the
        // rounded value as though it were the balance. `formatExact` is the
        // always-precise mode the same table defines for exactly this.
        accessibilityLabel={`${formatExact(amount, { bare: false, withUnit: true })}`}
      >
        {formatMoney(amount)}
      </Text>
      {caption ? (
        <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
          {caption}
        </Text>
      ) : null}
    </View>
  );
}

export function SectionHeader({
  title,
  action,
  style,
}: {
  title: string;
  action?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.sectionHeader, { marginBottom: theme.spacing.sm }, style]}>
      <Text variant="overline" tone="tertiary" style={styles.sectionTitle}>
        {title}
      </Text>
      {action}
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

export { Surface };

const styles = StyleSheet.create({
  meterCaption: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  meterCaptionText: { flexShrink: 1, marginRight: 8 },
  track: { overflow: 'hidden', width: '100%' },
  chip: { paddingHorizontal: 8, paddingVertical: 4, alignSelf: 'flex-start' },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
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
export function deltaColor(theme: Theme, good: boolean | null): string {
  if (good === null) return theme.colors.textTertiary;
  return good ? theme.colors.success : theme.colors.danger;
}
