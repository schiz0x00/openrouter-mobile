/**
 * List rows and the segmented control.
 *
 * `ListRow` is the app's workhorse: models, keys, activity entries, settings.
 * It owns the things that are easy to get subtly wrong on every screen — a
 * chevron that is announced as part of the button label, a disabled row that
 * still looks tappable, a value column that does not align between rows.
 *
 * Row rhythm variants (`density`, `inset`) exist so screens stop overriding
 * padding per row: `inset` is for a row that already sits inside a padded
 * surface (the Settings pattern), `density="compact"` is the tighter rhythm
 * `RowGroup` groups use. Explicit props always win over the group density.
 */

import React, { useContext } from 'react';
import {
  I18nManager,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { haptics, useTheme } from '../../theme/ThemeProvider';
import type { Theme } from '../../theme/tokens';
import { GroupedDensityContext } from './GroupedList';
import { Icon } from './Icon';
import { Text, type TextTone } from './Text';

/** The selected-segment fill: `selectedSubtle`, contrast-pinned in tokens. */
function selectedFill(theme: Theme): string {
  return theme.colors.selectedSubtle;
}

export interface ListRowProps {
  title: string;
  subtitle?: string;
  /** Max lines for the title. Defaults to 2 so large Dynamic Type wraps. */
  titleLines?: number;
  /** Max lines for the subtitle. Defaults to 2 (was 1: clipped at 2.0x). */
  subtitleLines?: number;
  /** Right-aligned value. Kept tabular so a column of rows lines up. */
  value?: string;
  valueTone?: TextTone;
  /** Secondary line under `value`, e.g. a percentage share. Max 2 lines. */
  detail?: string;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  onPress?: () => void;
  /** Shows a chevron and marks the row as a link. */
  navigates?: boolean;
  /**
   * Shows an external-link glyph before the chevron, for rows that leave the
   * app (the same affordance pair the docs links use).
   */
  external?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  /**
   * Row rhythm. `compact` tightens vertical padding and height for grouped
   * lists. Falls back to the enclosing `RowGroup` density when unset.
   */
  density?: 'default' | 'compact';
  /**
   * Grouped mode: drops the horizontal padding because the enclosing surface
   * already pads (the Settings pattern that used to need 17 overrides).
   */
  inset?: boolean;
  /** Disclosure state for expandable rows, merged into accessibilityState. */
  expanded?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  accessibilityHint?: string;
  /** Overrides the composed title/subtitle/value/detail label (e.g. to announce a trailing chip fact). */
  accessibilityLabel?: string;
}

export function ListRow({
  title,
  subtitle,
  titleLines = 2,
  subtitleLines = 2,
  value,
  valueTone = 'secondary',
  detail,
  leading,
  trailing,
  onPress,
  navigates,
  external = false,
  disabled = false,
  destructive = false,
  density,
  inset = false,
  expanded,
  style,
  testID,
  accessibilityHint,
  accessibilityLabel,
}: ListRowProps) {
  const theme = useTheme();
  const groupDensity = useContext(GroupedDensityContext);
  // Own prop wins; otherwise the enclosing RowGroup density decides
  // (`comfortable` there is this row's `default`).
  const compact = (density ?? groupDensity) === 'compact';

  // Precedence kept from the original row: a disabled row reads disabled even
  // when destructive, and `valueTone` only colours an enabled value. What
  // changed is the mechanism — no blanket opacity dim (which also washed the
  // text below contrast thresholds); every text slot maps to textDisabled.
  const titleTone: TextTone = disabled ? 'disabled' : destructive ? 'danger' : 'primary';
  const subtitleTone: TextTone = disabled ? 'disabled' : 'tertiary';
  const detailTone: TextTone = disabled ? 'disabled' : 'tertiary';

  // One label for the whole row so a screen reader reads "Model, Claude Opus,
  // $12.40, 40% of spend" as a sentence rather than five fragments.
  const a11yLabel =
    accessibilityLabel ?? [title, subtitle, value, detail].filter(Boolean).join(', ');

  const body = (
    <View
      style={[
        styles.row,
        compact ? styles.rowCompact : null,
        {
          paddingVertical: compact ? theme.spacing.sm : theme.spacing.md,
          paddingHorizontal: inset ? 0 : theme.spacing.lg,
          gap: theme.spacing.md,
        },
        style,
      ]}
    >
      {leading ? <View style={styles.leading}>{leading}</View> : null}

      <View style={styles.main}>
        <Text variant="body" tone={titleTone} numberOfLines={titleLines}>
          {title}
        </Text>
        {subtitle ? (
          <Text
            variant="caption"
            tone={subtitleTone}
            numberOfLines={subtitleLines}
            style={{ marginTop: theme.spacing.xxs }}
          >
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
            <Text variant="caption" tone={detailTone} tabular numberOfLines={2}>
              {detail}
            </Text>
          ) : null}
        </View>
      ) : null}

      {external ? (
        <View style={styles.trailing}>
          <Icon name="external" size={14} tone="tertiary" />
        </View>
      ) : null}
      {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
      {navigates || (external && !trailing) ? <Chevron /> : null}
    </View>
  );

  if (!onPress) {
    if (!accessibilityLabel) return body;
    return (
      <View accessible accessibilityLabel={a11yLabel} accessibilityHint={accessibilityHint}>
        {body}
      </View>
    );
  }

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
      accessibilityState={{
        disabled,
        ...(expanded !== undefined ? { expanded } : null),
      }}
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        // One press language: pressed fills surfacePressed, and web hover
        // reads the same fill so mouse users get the affordance sighted
        // touch users already had. Web keyboard focus gets the same accent
        // outline as `Button` (outline consumes no layout, unlike a border).
        pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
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
          chevron cannot drift away from the type scale. In RTL the chevron
          points the other way; flipping a text glyph via scaleX is local to
          this row (the Icon chevron handles its own flip in W1-6). */}
      <View style={{ transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }] }}>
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
 * Semantics are radiogroup/radio with `accessibilityState.selected` — the
 * pattern the Models sort control already proved out — never tablist/tab:
 * these segments switch a value, they do not switch panels, and announcing
 * "tab" promises a panel that does not exist.
 *
 * The selected segment lifts with an accent-tinted fill (`selectedSubtle`)
 * and an accent label, so selection is never colour-only on white text over
 * a near-black track. The change stays instant: a sliding pill would cost a
 * measured width and a UI-thread animation, deferred until it earns it.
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
      accessibilityRole="radiogroup"
      accessibilityLabel={accessibilityLabel}
      style={[
        {
          flexDirection: 'row',
          backgroundColor: theme.colors.surfaceSunken,
          borderRadius: theme.radius.sm,
          padding: 2,
          // No container opacity when disabled: the tokens raised
          // `textDisabled` to clear 3:1 on its hardest ground on the
          // condition that primitives do not dim a second time (the
          // `ListRow`/`Button` rule). Disabled segments map their label
          // and fill to the disabled tones below instead.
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
            accessibilityRole="radio"
            // `selected` *and* `disabled`. The disabled flag was missing, so a
            // greyed-out range picker announced four live options and a
            // screen-reader user could not tell it was inert.
            accessibilityState={{ selected, disabled }}
            accessibilityLabel={option.label}
            style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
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
                paddingHorizontal: theme.spacing.xxs,
                borderRadius: theme.radius.xs,
                // Disabled selected segments drop to the pressed surface
                // tone rather than the accent-tinted selected fill — the
                // disabled mapping `ListRow`/`Button` use, with no opacity.
                backgroundColor: selected
                  ? disabled
                    ? theme.colors.surfacePressed
                    : selectedFill(theme)
                  : 'transparent',
                borderWidth: selected ? theme.hairline : 0,
                borderColor: theme.colors.border,
              },
              // Pressed feedback was missing entirely: the four segments gave
              // no sign a tap landed until the selection moved, which on a
              // control that re-queries a whole screen felt like it had
              // swallowed the press. Opacity rather than a fill, so the
              // press does not also change which segment reads as selected.
              pressed && !disabled ? { opacity: theme.press.opacity } : null,
              // Web keyboard focus: the same accent outline `Button` shows,
              // so focus is visible on the radio the keyboard lands on.
              focused && !disabled
                ? {
                    outlineColor: theme.colors.accent,
                    outlineWidth: 2,
                    outlineStyle: 'solid' as const,
                  }
                : null,
            ]}
          >
            <Text
              variant="caption"
              tone={disabled ? 'disabled' : selected ? 'accent' : 'tertiary'}
              center
              style={selected && !disabled ? { fontWeight: '700' } : undefined}
              numberOfLines={2}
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
      importantForAccessibility="no-hide-descendants"
    >
      <Text variant="caption" tone="secondary" style={{ fontWeight: '700' }}>
        {initials || '?'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  // minHeight, never height: at 2.0x Dynamic Type the two-line title/subtitle
  // must grow the row instead of clipping inside a fixed box.
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 56 },
  rowCompact: { minHeight: 44 },
  main: { flex: 1, minWidth: 0 },
  leading: { width: 36, alignItems: 'center' },
  trailing: { width: 16, alignItems: 'flex-end' },
  // Was a hard 140pt cap, which truncated long values at large type sizes.
  // The value column now shrinks (and wraps its detail line) instead of
  // clipping, while the title column keeps the remaining space.
  trailingValue: { alignItems: 'flex-end', flexShrink: 1, minWidth: 0 },
});
