/**
 * List rows and the segmented control.
 *
 * `ListRow` is the app's workhorse: models, keys, activity entries, settings.
 * It owns the things that are easy to get subtly wrong on every screen — a
 * chevron that is announced as part of the button label, a disabled row that
 * still looks tappable, a value column that does not align between rows.
 */

import React from 'react';
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { haptics, useTheme } from '../../theme/ThemeProvider';
import { Text, type TextTone } from './Text';

export interface ListRowProps {
  title: string;
  subtitle?: string;
  /** Right-aligned value. Kept tabular so a column of rows lines up. */
  value?: string;
  valueTone?: TextTone;
  /** Secondary line under `value`, e.g. a percentage share. */
  detail?: string;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  onPress?: () => void;
  /** Shows a chevron and marks the row as a link. */
  navigates?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  accessibilityHint?: string;
}

export function ListRow({
  title,
  subtitle,
  value,
  valueTone = 'secondary',
  detail,
  leading,
  trailing,
  onPress,
  navigates,
  disabled = false,
  destructive = false,
  style,
  testID,
  accessibilityHint,
}: ListRowProps) {
  const theme = useTheme();
  const titleTone: TextTone = disabled ? 'disabled' : destructive ? 'danger' : 'primary';

  // One label for the whole row so a screen reader reads "Model, Claude Opus,
  // $12.40, 40% of spend" as a sentence rather than five fragments.
  const a11yLabel = [title, subtitle, value, detail].filter(Boolean).join(', ');

  const body = (
    <View
      style={[
        styles.row,
        {
          paddingVertical: theme.spacing.md,
          paddingHorizontal: theme.spacing.lg,
          opacity: disabled ? 0.5 : 1,
          gap: theme.spacing.md,
        },
        style,
      ]}
    >
      {leading ? <View style={styles.leading}>{leading}</View> : null}

      <View style={styles.main}>
        <Text variant="body" tone={titleTone} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="tertiary" numberOfLines={1} style={{ marginTop: 2 }}>
            {subtitle}
          </Text>
        ) : null}
      </View>

      {value !== undefined || detail ? (
        <View style={styles.trailingValue}>
          {value !== undefined ? (
            <Text
              variant="callout"
              tone={disabled ? 'disabled' : valueTone}
              tabular
              numberOfLines={1}
            >
              {value}
            </Text>
          ) : null}
          {detail ? (
            <Text variant="caption" tone="tertiary" tabular numberOfLines={1}>
              {detail}
            </Text>
          ) : null}
        </View>
      ) : null}

      {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
      {navigates && !trailing ? <Chevron /> : null}
    </View>
  );

  if (!onPress) return body;

  return (
    <Pressable
      testID={testID}
      onPress={() => {
        void haptics.selection();
        onPress();
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      style={({ pressed }) => (pressed ? { backgroundColor: theme.colors.surfacePressed } : null)}
    >
      {body}
    </Pressable>
  );
}

function Chevron() {
  const theme = useTheme();
  return (
    <View style={styles.trailing}>
      {/* The glyph is set on the headline metrics, not a literal, so the
          chevron cannot drift away from the type scale. */}
      <Text
        variant="body"
        tone="tertiary"
        style={{
          fontSize: theme.type.headline.fontSize,
          lineHeight: theme.type.headline.lineHeight,
        }}
      >
        ›
      </Text>
    </View>
  );
}

export interface SegmentedProps<T extends string> {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}

/**
 * A single-choice control, used for the time range.
 *
 * The selected segment lifts to a raised fill with a hairline border so the
 * change is legible at a glance without a sliding indicator, which would cost
 * a measured width and a UI-thread animation for very little gain at four
 * options. Colour alone is never the only signal: the weight changes too.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
  style,
  accessibilityLabel,
}: SegmentedProps<T>) {
  const theme = useTheme();
  const index = Math.max(
    0,
    options.findIndex((o) => o.value === value)
  );
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel}
      style={[
        {
          flexDirection: 'row',
          backgroundColor: theme.colors.surfaceSunken,
          borderRadius: theme.radius.sm,
          padding: 2,
          opacity: disabled ? 0.5 : 1,
        },
        style,
      ]}
    >
      {options.map((option, i) => {
        const selected = i === index;
        return (
          <Pressable
            key={option.value}
            onPress={() => {
              void haptics.selection();
              onChange(option.value);
            }}
            disabled={disabled}
            accessibilityRole="tab"
            // `selected` *and* `disabled`. The disabled flag was missing, so a
            // greyed-out range picker announced four live tabs and a
            // screen-reader user could not tell it was inert.
            accessibilityState={{ selected, disabled }}
            accessibilityLabel={option.label}
            style={({ pressed }) => [
              {
                flex: 1,
                // 44pt, the house minimum for every interactive control. This is
                // the app's primary range picker, so a 32pt segment means a user
                // aiming at "30d" has a good chance of landing on a neighbour and
                // silently re-querying a different window. `minHeight` rather
                // than `height` so a longer label or a larger Dynamic Type
                // setting grows the target instead of clipping it.
                //
                // `hitSlop` would *not* work here: a Pressable's touch area never
                // extends past its parent, and the track is only 36pt tall, so a
                // vertical hitSlop would be clipped back to the track.
                minHeight: 44,
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: theme.radius.xs,
                backgroundColor: selected ? theme.colors.surfaceElevated : 'transparent',
                borderWidth: selected ? theme.hairline : 0,
                borderColor: theme.colors.border,
              },
              // Pressed feedback was missing entirely: the four segments gave
              // no sign a tap landed until the selection moved, which on a
              // control that re-queries a whole screen felt like it had
              // swallowed the press. Opacity rather than a fill, so the
              // press does not also change which segment reads as selected.
              pressed && !disabled ? { opacity: 0.6 } : null,
            ]}
          >
            <Text
              variant="caption"
              tone={selected ? 'primary' : 'tertiary'}
              style={selected ? { fontWeight: '700' } : undefined}
              numberOfLines={1}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** A letter avatar for a model provider or key name. */
export function Avatar({
  label,
  size = 36,
  color,
  style,
}: {
  label: string;
  size?: number;
  color?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const initials = label
    .split(/[\s/:.-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <View
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 3,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: color ?? theme.colors.surfacePressed,
        },
        style,
      ]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <Text variant="caption" tone="secondary" style={{ fontWeight: '700' }}>
        {initials || '?'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 56 },
  main: { flex: 1, minWidth: 0 },
  leading: { width: 36, alignItems: 'center' },
  trailing: { width: 16, alignItems: 'flex-end' },
  trailingValue: { alignItems: 'flex-end', maxWidth: 140 },
});
