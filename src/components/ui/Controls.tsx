/**
 * List rows and the segmented control.
 *
 * `ListRow` owns the easy-to-get-wrong row details: a chevron announced as
 * part of the button label, disabled rows that don't look tappable, and a
 * value column aligned between rows. `density`/`inset` give rows a shared
 * rhythm so screens stop overriding padding per row; explicit props win
 * over the enclosing `RowGroup` density.
 */

import React, { forwardRef, memo, useCallback, useContext, useRef } from 'react';
import {
  I18nManager,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { haptics, useTheme } from '../../theme/ThemeProvider';
import { GroupedDensityContext } from './GroupedList';
import { RowChevron, RowExternal } from './Icon';
import { SurfaceLevelContext } from './Surface';
import { Text, type TextTone } from './Text';
import { useDisplayFontScale } from './useDisplayFontScale';

export interface ListRowProps {
  title: string;
  subtitle?: string;
  /** Max lines for the title. Defaults to 2 so large Dynamic Type wraps. */
  titleLines?: number;
  /** Tone-only override for the title ink; wins over the disabled/destructive mapping. */
  titleTone?: TextTone;
  /** Max lines for the subtitle. Defaults to 2. */
  subtitleLines?: number;
  /** Right-aligned value. Kept tabular so a column of rows lines up. */
  value?: string;
  /** Max lines for value (default 2 so large type wraps). */
  valueLines?: number;
  valueTone?: TextTone;
  /** Secondary line under `value`, e.g. a percentage share. Max 2 lines. */
  detail?: string;
  /**
   * Static node under `detail` (or under `value`) in the same right-aligned
   * trailing-value column, e.g. a status `Chip`. Content only, never
   * interactive, and not folded into the composed accessibility label —
   * supply `accessibilityLabel` whole when its fact must be announced.
   */
  trailingBelow?: React.ReactNode;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  onPress?: () => void;
  /** Shows a chevron and marks the row as a link. */
  navigates?: boolean;
  /** Shows an external-link glyph before the chevron, for rows that leave the app. */
  external?: boolean;
  disabled?: boolean;
  /**
   * Read-only content, not an inert control: pair with `disabled` so the row
   * still announces disabled and blocks presses, but the text ink stays on
   * the enabled tones instead of mapping to `textDisabled`. Trailing
   * affordances still follow `disabled` — they signal tappability.
   */
  readOnly?: boolean;
  destructive?: boolean;
  /** Row rhythm; falls back to the enclosing `RowGroup` density when unset. */
  density?: 'default' | 'compact';
  /** Drops horizontal padding because the enclosing surface already pads. */
  inset?: boolean;
  /** Disclosure state for expandable rows, merged into accessibilityState. */
  expanded?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  accessibilityHint?: string;
  /** Overrides the composed title/subtitle/value/detail label. */
  accessibilityLabel?: string;
}

/**
 * Forwards its ref to the host `Pressable` (pressable rows) or wrapping
 * `View` (static rows), so a caller can `setAccessibilityFocus` the row
 * that invoked a sheet and land focus back on it when the sheet closes.
 */
export const ListRow = memo(
  forwardRef<View, ListRowProps>(function ListRow(
    {
      title,
      subtitle,
      titleLines = 2,
      titleTone,
      subtitleLines = 2,
      value,
      valueLines = 2,
      valueTone = 'secondary',
      detail,
      trailingBelow,
      leading,
      trailing,
      onPress,
      navigates,
      external = false,
      disabled = false,
      readOnly = false,
      destructive = false,
      density,
      inset = false,
      expanded,
      style,
      testID,
      accessibilityHint,
      accessibilityLabel,
    },
    ref
  ) {
    const theme = useTheme();
    const groupDensity = useContext(GroupedDensityContext);
    // Pressed fill follows the enclosing surface: `surfacePressed` is
    // near-invisible against sunken/elevated grounds, so those step further.
    const surfaceLevel = useContext(SurfaceLevelContext);
    const pressedFill =
      surfaceLevel === 'sunken'
        ? theme.colors.surfacePressedSunken
        : surfaceLevel === 'elevated'
          ? theme.name === 'dark'
            ? theme.colors.borderStrong
            : theme.colors.surfacePressedSunken
          : theme.colors.surfacePressed;
    const compact = (density ?? groupDensity) === 'compact';

    // Disabled rows map every text slot to `textDisabled` (no opacity dim).
    // Exceptions: `readOnly` keeps enabled ink, and an explicit `titleTone`
    // wins the title slot. Neither touches disabled semantics below.
    const inkDisabled = disabled && !readOnly;
    const titleToneResolved: TextTone =
      titleTone ?? (inkDisabled ? 'disabled' : destructive ? 'danger' : 'primary');
    const subtitleTone: TextTone = inkDisabled ? 'disabled' : 'tertiary';
    const detailTone: TextTone = inkDisabled ? 'disabled' : 'tertiary';
    // Glyphs signal tappability, so they follow `disabled` even under `readOnly`.
    const trailingTone: TextTone = disabled ? 'disabled' : 'tertiary';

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
          <Text variant="body" tone={titleToneResolved} numberOfLines={titleLines}>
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

        {value !== undefined || detail || trailingBelow ? (
          <View style={styles.trailingValue}>
            {value !== undefined ? (
              <Text
                variant="callout"
                tone={inkDisabled ? 'disabled' : valueTone}
                tabular
                numberOfLines={valueLines}
              >
                {value}
              </Text>
            ) : null}
            {detail ? (
              <Text variant="caption" tone={detailTone} tabular numberOfLines={2}>
                {detail}
              </Text>
            ) : null}
            {trailingBelow ? (
              <View
                style={{
                  alignItems: 'flex-end',
                  ...(value !== undefined || detail ? { marginTop: theme.spacing.xxs } : null),
                }}
              >
                {trailingBelow}
              </View>
            ) : null}
          </View>
        ) : null}

        {external ? (
          <View style={styles.trailing}>
            <RowExternal size={14} tone={trailingTone} />
          </View>
        ) : null}
        {trailing ? <View style={styles.trailingCaller}>{trailing}</View> : null}
        {navigates || (external && !trailing) ? (
          <View style={styles.trailing}>
            <RowChevron size={16} tone={trailingTone} />
          </View>
        ) : null}
      </View>
    );

    if (!onPress) {
      // A static row with a label, hint, or disabled state groups into one
      // accessible stop announcing that state. A plain enabled row gets no
      // extra stop, unless a forwarded ref/testID needs a host View.
      if (!accessibilityLabel && !accessibilityHint && !disabled) {
        if (!testID && ref == null) return body;
        return (
          <View ref={ref} testID={testID}>
            {body}
          </View>
        );
      }
      return (
        <View
          ref={ref}
          accessible
          testID={testID}
          accessibilityLabel={a11yLabel}
          accessibilityHint={accessibilityHint}
          accessibilityState={{ disabled }}
        >
          {body}
        </View>
      );
    }

    return (
      <Pressable
        ref={ref}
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
        {...(Platform.OS === 'web'
          ? ({
              ...(expanded !== undefined ? { 'aria-expanded': expanded } : null),
            } as Record<string, unknown>)
          : null)}
        style={({
          pressed,
          hovered,
          focused,
        }: {
          pressed: boolean;
          hovered?: boolean;
          focused?: boolean;
        }) => [
          // Pressed/hover share `pressedFill`. Web focus gets an inset
          // accent outline (`outlineOffset: -2`) so overflow-hidden
          // surfaces can't clip it, and inset rows clip their pressed
          // fill to the card's rounded corners.
          {
            ...(pressed || hovered ? { backgroundColor: pressedFill } : null),
            ...(inset ? { borderRadius: theme.radius.md } : null),
          },
          focused && !disabled
            ? {
                outlineColor: theme.colors.accent,
                outlineWidth: 2,
                outlineOffset: -2,
                outlineStyle: 'solid' as const,
              }
            : null,
        ]}
      >
        {body}
      </Pressable>
    );
  })
);
ListRow.displayName = 'ListRow';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  /**
   * Spoken name when `label` is too terse to announce alone (e.g. visible
   * `7D` speaking `7D — Previous 7 completed days`). Defaults to `label`.
   */
  spokenLabel?: string;
  /** This segment alone is unavailable; the control-level `disabled` disables all. */
  disabled?: boolean;
  /** Why this segment is unavailable, announced as its `accessibilityHint`. */
  disabledReason?: string;
}

export interface SegmentedProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}

/**
 * Single-choice control with radiogroup/radio semantics — never tablist/tab,
 * since segments switch a value, not panels. `selected` and `checked` both
 * ride in accessibilityState: TalkBack reads `isChecked` for radios, and
 * `selected` alone maps only to `isSelected`.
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
  const index = options.findIndex((o) => o.value === value);
  const segmentRefs = useRef<({ focus?: () => void } | null)[]>([]);
  // Shared refcounted store (seeded from Dimensions, sanitizes bad scales,
  // bails out on unchanged-scale events): the wrap decision must follow a
  // mid-session font-size change on this same mount.
  const fontScale = useDisplayFontScale();
  const wrapLarge = fontScale >= 1.3 && options.length >= 4;
  const segmentDisabled = useCallback(
    (option: SegmentedOption<T> | undefined) => disabled || (option?.disabled ?? false),
    [disabled]
  );
  const firstEnabledIndex = options.findIndex((o) => !o.disabled);
  const lastEnabledIndex = options.reduce((last, o, i) => (o.disabled ? last : i), -1);
  // Next enabled segment from `from` in `direction`, wrapping.
  const nextEnabledIndex = useCallback(
    (from: number, direction: 1 | -1): number => {
      if (disabled || options.length === 0) return -1;
      for (let step = 1; step <= options.length; step += 1) {
        const idx =
          (((from + direction * step) % options.length) + options.length) % options.length;
        if (!options[idx]?.disabled) return idx;
      }
      return -1;
    },
    [disabled, options]
  );
  const selectAt = useCallback(
    (i: number) => {
      const opt = options[i];
      if (!opt || segmentDisabled(opt)) return;
      void haptics.selection();
      onChange(opt.value);
      if (Platform.OS === 'web') segmentRefs.current[i]?.focus?.();
    },
    [onChange, options, segmentDisabled]
  );
  if (options.length === 0) return null;
  // One roving tab stop: the selected segment, else the first enabled one.
  const tabStopIndex = index >= 0 && !options[index]?.disabled ? index : firstEnabledIndex;
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={accessibilityLabel}
      style={[
        {
          flexDirection: 'row',
          flexWrap: wrapLarge ? 'wrap' : 'nowrap',
          backgroundColor: theme.colors.surfaceSunken,
          borderWidth: theme.hairline,
          borderColor: theme.colors.borderStrong,
          borderRadius: theme.radius.sm,
          padding: 2,
          gap: wrapLarge ? theme.spacing.xxs : 0,
          // No container opacity when disabled — segments map to disabled
          // tones instead (see `ListRow`).
        },
        style,
      ]}
    >
      {options.map((option, i) => {
        const selected = i === index;
        const optionDisabled = segmentDisabled(option);
        const tabbable = i === tabStopIndex && !optionDisabled;
        return (
          <Pressable
            key={option.value}
            ref={(r) => {
              segmentRefs.current[i] = r;
            }}
            onPress={() => {
              if (optionDisabled) return;
              void haptics.selection();
              onChange(option.value);
            }}
            disabled={optionDisabled}
            accessibilityRole="radio"
            {...(Platform.OS === 'web'
              ? ({
                  tabIndex: optionDisabled ? -1 : tabbable ? 0 : -1,
                  'aria-checked': selected,
                  onKeyDown: (e: {
                    key: string;
                    preventDefault?: () => void;
                    repeat?: boolean;
                  }) => {
                    if (optionDisabled || e.repeat) return;
                    if (e.key === ' ') {
                      e.preventDefault?.();
                      void haptics.selection();
                      onChange(option.value);
                    } else if (
                      e.key === 'ArrowRight' ||
                      e.key === 'ArrowDown' ||
                      e.key === 'ArrowLeft' ||
                      e.key === 'ArrowUp'
                    ) {
                      e.preventDefault?.();
                      // Arrows wrap and skip disabled segments. Only the
                      // horizontal pair flips under RTL, where the row
                      // mirrors; `isRTL` is read at handler time.
                      const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown';
                      const horizontal = e.key === 'ArrowRight' || e.key === 'ArrowLeft';
                      const direction: 1 | -1 =
                        horizontal && I18nManager.isRTL ? (forward ? -1 : 1) : forward ? 1 : -1;
                      selectAt(nextEnabledIndex(i, direction));
                    } else if (e.key === 'Home') {
                      e.preventDefault?.();
                      selectAt(firstEnabledIndex);
                    } else if (e.key === 'End') {
                      e.preventDefault?.();
                      selectAt(lastEnabledIndex);
                    }
                  },
                } as Record<string, unknown>)
              : null)}
            accessibilityState={{ selected, checked: selected, disabled: optionDisabled }}
            accessibilityLabel={option.spokenLabel ?? option.label}
            accessibilityHint={option.disabled ? option.disabledReason : undefined}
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
                flex: wrapLarge ? undefined : 1,
                ...(wrapLarge ? { flexBasis: '48%', flexGrow: 1, flexShrink: 1 } : null),
                // 44pt minimum target; `minHeight` (not `height`) so larger
                // type grows the target instead of clipping. `hitSlop`
                // can't help — the track clips overshoot to its own height.
                minHeight: 44,
                alignItems: 'center',
                justifyContent: 'center',
                paddingHorizontal: theme.spacing.xxs,
                borderRadius: theme.radius.xs,
                backgroundColor: selected
                  ? optionDisabled
                    ? theme.colors.surfacePressed
                    : theme.colors.selectedSubtle
                  : 'transparent',
                // Every segment reserves the same 1.5pt border so selection
                // never shifts layout.
                borderWidth: 1.5,
                borderColor: selected ? theme.colors.accent : 'transparent',
              },
              // Pressed/hovered unselected sits on `surfacePressedSunken`
              // (visible against the sunken track in both themes).
              pressed && !optionDisabled
                ? { backgroundColor: theme.colors.surfacePressedSunken }
                : hovered && !optionDisabled && !selected
                  ? { backgroundColor: theme.colors.surfacePressedSunken }
                  : null,
              focused && !optionDisabled
                ? {
                    outlineColor: theme.colors.accent,
                    outlineWidth: 2,
                    outlineStyle: 'solid' as const,
                  }
                : null,
            ]}
          >
            {/* Children-as-function: the label ink must follow the pressed/
                hovered fill, which only this callback can see. On that fill
                the resting inks fail AA in light, so the label steps to
                `accentPressed` (selected) / `textSecondary` (unselected);
                a hovered selected segment keeps `accent` on `selectedSubtle`. */}
            {({
              pressed: segPressed,
              hovered: segHovered,
            }: {
              pressed: boolean;
              hovered?: boolean;
            }) => {
              const onPressedFill = !optionDisabled && (segPressed || (segHovered && !selected));
              return (
                <Text
                  variant="caption"
                  tone={
                    optionDisabled
                      ? 'disabled'
                      : selected
                        ? 'accent'
                        : onPressedFill
                          ? 'secondary'
                          : 'tertiary'
                  }
                  center
                  style={
                    selected && !optionDisabled
                      ? {
                          fontWeight: '700',
                          ...(onPressedFill ? { color: theme.colors.accentPressed } : null),
                        }
                      : undefined
                  }
                  numberOfLines={2}
                >
                  {option.label}
                </Text>
              );
            }}
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Two-letter monogram for a label: split on runs of non-word characters,
 * where a word character is `[0-9A-Za-z]` or any code point ≥ U+0080 (so
 * accented/CJK letters and emoji stay whole). First code point per part,
 * never a lone surrogate.
 */
function initialsForLabel(label: string): string {
  return label
    .trim()
    .split(/[^0-9A-Za-z\u0080-\uFFFF]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => (Array.from(part)[0] ?? '').toUpperCase())
    .join('');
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
  const initials = initialsForLabel(label);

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
      {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
    >
      <Text variant="caption" tone="secondary" style={{ fontWeight: '700' }}>
        {initials || '?'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  // minHeight, never height: rows must grow at large Dynamic Type, not clip.
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 56 },
  rowCompact: { minHeight: 44 },
  main: { flex: 1, minWidth: 0 },
  leading: { width: 36, alignItems: 'center' },
  // Internal affordances only (chevron, external glyph): a fixed 16pt slot
  // so the glyph column lines up. Caller `trailing` must not use this slot.
  trailing: { minWidth: 16, alignItems: 'flex-end', flexShrink: 0 },
  // Caller-supplied trailing shrink-wraps its content.
  trailingCaller: { flexShrink: 0 },
  // Capped at 45% of the row so the title keeps the majority at large type.
  trailingValue: { alignItems: 'flex-end', flexShrink: 1, minWidth: 0, maxWidth: '45%' },
});
