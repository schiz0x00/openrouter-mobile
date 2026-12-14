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
import type { Theme } from '../../theme/tokens';
import { GroupedDensityContext } from './GroupedList';
import { RowChevron, RowExternal } from './Icon';
import { SurfaceLevelContext } from './Surface';
import { Text, type TextTone } from './Text';
import { useDisplayFontScale } from './useDisplayFontScale';

/** The selected-segment fill: `selectedSubtle`, contrast-pinned in tokens. */
function selectedFill(theme: Theme): string {
  return theme.colors.selectedSubtle;
}

export interface ListRowProps {
  title: string;
  subtitle?: string;
  /** Max lines for the title. Defaults to 2 so large Dynamic Type wraps. */
  titleLines?: number;
  /**
   * Tone-only override for the title ink (e.g. de-emphasising a disabled
   * key's name to `secondary` while the row stays pressable). When set it
   * wins over the disabled/destructive mapping; it never touches
   * accessibility state or press behaviour.
   */
  titleTone?: TextTone;
  /** Max lines for the subtitle. Defaults to 2 (was 1: clipped at 2.0x). */
  subtitleLines?: number;
  /** Right-aligned value. Kept tabular so a column of rows lines up. */
  value?: string;
  /** Max lines for value (default 2 so large type wraps). */
  valueLines?: number;
  valueTone?: TextTone;
  /** Secondary line under `value`, e.g. a percentage share. Max 2 lines. */
  detail?: string;
  /**
   * Static node rendered under `detail` (or under `value` when there is no
   * detail) inside the same right-aligned trailing-value column, e.g. a
   * status `Chip` under a key's spend. This is the slot the keys list used
   * to hand-build with a caller `trailing` column (value + detail + chip):
   * driving it from `value`/`detail`/`trailingBelow` keeps the money
   * column's right edge — and its 45% cap — on the one shared column
   * instead of a per-screen re-stack. Content only, never interactive (the
   * row owns the press). Its text is not folded into the composed
   * accessibility label, so a caller whose chip carries a fact a reader
   * must hear supplies `accessibilityLabel` whole (KeyRow already does).
   */
  trailingBelow?: React.ReactNode;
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
  /**
   * Read-only content, not an inert control: pair with `disabled` so the row
   * still announces `accessibilityState={{ disabled: true }}` and blocks
   * presses, but the text ink stays on the enabled tones (title, subtitle,
   * detail and the `valueTone` value) instead of mapping to `textDisabled`.
   * For values the user must actually read (a lifetime cap), where greying
   * to `textDisabled` would hide the very content the row exists to show.
   * Trailing affordances (chevron / external glyph) still follow `disabled`:
   * they signal tappability, which a read-only row must not claim.
   */
  readOnly?: boolean;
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

/**
 * Forwards its ref to the host `Pressable` (pressable rows) or the wrapping
 * `View` (static rows) — both are `View`-ref hosts in React Native — so a
 * caller can `setAccessibilityFocus` the row that invoked a sheet/dialog and
 * land focus back on it when the sheet closes (the workspaces budget-editor
 * return-focus fix). Without it there is no node handle for the row itself:
 * the row's `testID` reaches the host, but a testID is not a focus target.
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
    // The enclosing surface level picks the pressed fill below: a row on a
    // sunken well presses to the further-stepped `surfacePressedSunken`,
    // since `surfacePressed` is ~1.04:1 against `surfaceSunken` in light;
    // a row on an elevated sheet panel mirrors `IconButton` in Button.tsx
    // (dark `borderStrong` / light `surfacePressedSunken`), since
    // `surfacePressed` is an invisible ~1.02:1 wash against the panel in
    // dark and pressing would show nothing at all.
    const surfaceLevel = useContext(SurfaceLevelContext);
    const pressedFill =
      surfaceLevel === 'sunken'
        ? theme.colors.surfacePressedSunken
        : surfaceLevel === 'elevated'
          ? theme.name === 'dark'
            ? theme.colors.borderStrong
            : theme.colors.surfacePressedSunken
          : theme.colors.surfacePressed;
    // Own prop wins; otherwise the enclosing RowGroup density decides
    // (`comfortable` there is this row's `default`).
    const compact = (density ?? groupDensity) === 'compact';

    // Precedence kept from the original row: a disabled row reads disabled even
    // when destructive, and `valueTone` only colours an enabled value. What
    // changed is the mechanism — no blanket opacity dim (which also washed the
    // text below contrast thresholds); every text slot maps to textDisabled.
    // Two deliberate exceptions, neither of which touches disabled semantics
    // (accessibilityState / press-blocking below still key off `disabled`):
    // `readOnly` keeps the text ink on the enabled branch — the row's content
    // is real information the user must read, not an inert control — and an
    // explicit `titleTone` wins the title slot outright (tone-only
    // de-emphasis, e.g. a disabled key's name while the row stays pressable).
    const inkDisabled = disabled && !readOnly;
    const titleToneResolved: TextTone =
      titleTone ?? (inkDisabled ? 'disabled' : destructive ? 'danger' : 'primary');
    const subtitleTone: TextTone = inkDisabled ? 'disabled' : 'tertiary';
    const detailTone: TextTone = inkDisabled ? 'disabled' : 'tertiary';
    // The trailing affordances follow the text into the disabled tone: a
    // disabled row must never read tappable via a full-strength chevron or
    // external-link glyph either. This one stays keyed on `disabled` alone —
    // under `readOnly` the text remains readable content, but the glyphs
    // still signal (correctly) that there is nothing to tap.
    const trailingTone: TextTone = disabled ? 'disabled' : 'tertiary';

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
            {/* The static-SVG `RowExternal`, not a per-instance `SymbolView`:
                every leaving-the-app row (the six Settings rows included)
                used to pay an Android font-load effect for this glyph. */}
            <RowExternal size={14} tone={trailingTone} />
          </View>
        ) : null}
        {trailing ? <View style={styles.trailingCaller}>{trailing}</View> : null}
        {navigates || (external && !trailing) ? <Chevron tone={trailingTone} /> : null}
      </View>
    );

    if (!onPress) {
      // A disabled static row groups into one accessible stop carrying
      // `accessibilityState={{ disabled }}` even when the caller supplies no
      // label/hint — the plain branch used to return the bare body, so e.g.
      // the workspaces unknown-cadence budget rows announced as ordinary text
      // and never as disabled, unlike the pressable `BudgetRow` beside them.
      // Grouped rows always announce the state (false included, like the
      // pressable branch and `Button`), never a dropped/undefined one.
      if (!accessibilityLabel && !accessibilityHint && !disabled) {
        // Enabled plain static row: no extra accessible stop, exactly as
        // before — but a caller's forwarded ref (or a testID) still needs a
        // host View to land on, so only the truly bare case returns `body`.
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
          // One press language: pressed fills surfacePressed (or, on a
          // sunken surface, the further-stepped surfacePressedSunken; on an
          // elevated panel, the `IconButton` elevated step above), and
          // web hover reads the same fill so mouse users get the
          // affordance sighted touch users already had. Web keyboard focus
          // gets the same accent outline as `Button` (outline consumes no
          // layout, unlike a border). Inset rows sit inside a padded card,
          // so their pressed fill clips to the card's rounded corners
          // instead of spilling square. The outline itself is inset
          // (`outlineOffset: -2`, the byok.tsx row precedent): it is drawn
          // inside the row box, so a row spanning an overflow-hidden
          // surface (picker wells, padded cards) keeps a whole focus ring
          // instead of the outside half being clipped to stray bars — and
          // the ring never spills past the card edge it sits inside.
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
// `memo` around the `forwardRef` keeps the named function's display name
// (`ListRow`) for DevTools / test diagnostics instead of an anonymous memo.
ListRow.displayName = 'ListRow';

function Chevron({ tone = 'tertiary' }: { tone?: TextTone }) {
  return (
    <View style={styles.trailing}>
      {/* The shared static-SVG `RowChevron` (exact 16dp box, its own RTL
          flip) — the same renderer the chart rows use, so every disclosure
          chevron on a screen weighs and sits identically, and no per-row
          platform-font glyph or SymbolView font-load is paid here. */}
      <RowChevron size={16} tone={tone} />
    </View>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  /**
   * Spoken name when the visible `label` is too terse to announce alone —
   * the time-range segments are the case in point: visible `7D` must speak
   * `7D — Previous 7 completed days`, not the bare code. Defaults to
   * `label`, so existing callers are unchanged; the visible text never
   * changes, and a spoken name that starts with the visible label keeps
   * label-in-name. Callers build it from their own full label
   * (`` `${shortLabel} — ${label}` ``) — the control does not know what a
   * code expands to.
   */
  spokenLabel?: string;
  /**
   * This segment alone is unavailable (the whole-control `disabled` on
   * `SegmentedProps` still disables every segment). A per-option disabled
   * segment renders disabled — disabled ink/state, no press, skipped by
   * keyboard arrows — instead of looking selectable and refusing the tap
   * in `onChange` (the BYOK workspace-scope case: Global stays selectable
   * while the workspace roster loads, Workspace does not).
   */
  disabled?: boolean;
  /**
   * Why this segment is unavailable, announced as its `accessibilityHint`.
   * Pair it with `disabled` so a screen-reader user hears the reason, not
   * just that the radio is inert.
   */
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
 * A single-choice control, used for the time range.
 *
 * Semantics are radiogroup/radio with `accessibilityState.selected` *and*
 * `checked` (Android TalkBack reads `isChecked` for the radio class, where
 * `selected` alone maps only to `isSelected` and no segment announces as
 * checked; the pair is harmless on iOS/web) — the pattern the Models sort
 * control already proved out — never tablist/tab:
 * these segments switch a value, they do not switch panels, and announcing
 * "tab" promises a panel that does not exist.
 *
 * The selected segment lifts with an accent-tinted fill (`selectedSubtle`),
 * a 1.5pt accent border, and an accent label, so selection is never
 * colour-only on white text over a near-black track — and never rests on
 * the hairline `border`, which was ~1.1:1 against the sunken track in
 * both themes. The change stays instant: a sliding pill would cost a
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
  const index = options.findIndex((o) => o.value === value);
  const segmentRefs = useRef<({ focus?: () => void } | null)[]>([]);
  // Subscribed, not read once at render: the wrap decision must follow a
  // mid-session Dynamic Type / font-size change (changed in Settings while
  // backgrounded, then returning to this same mount), not only the next
  // cold render. The shared `useDisplayFontScale` store is the one
  // refcounted `Dimensions` subscription every primitive reads: it is
  // seeded from `Dimensions.get('window').fontScale` so the first commit
  // is already correct, sanitizes a non-finite/non-positive scale to 1,
  // and bails out via `Object.is` on the unchanged-scale events (keyboard
  // resizes, rotations, split-screen drags) that used to fan out a
  // `setFontScale` per `Segmented` instance — three of them across the
  // always-mounted Overview/Usage tabs alone.
  const fontScale = useDisplayFontScale();
  const wrapLarge = fontScale >= 1.3 && options.length >= 4;
  // Per-option disabled folds into the whole-control flag for every
  // segment-level decision (ink, fill, tab stop, keyboard routing), so the
  // rest of the component only ever reasons about `segmentDisabled`.
  const segmentDisabled = useCallback(
    (option: SegmentedOption<T> | undefined) => disabled || (option?.disabled ?? false),
    [disabled]
  );
  const firstEnabledIndex = options.findIndex((o) => !o.disabled);
  const lastEnabledIndex = options.reduce((last, o, i) => (o.disabled ? last : i), -1);
  // Next enabled segment from `from` in `direction`, wrapping — arrows must
  // skip a disabled radio rather than land on (or select) it.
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
  // No options, no track: an empty radiogroup (a group with zero radios)
  // is a dead stop for AT and a stray sunken bar for sighted users.
  if (options.length === 0) return null;
  // The one roving tab stop: the selected segment, unless it (or the
  // no-selection fallback) is per-option disabled — then the first enabled
  // segment, so the group stays reachable without ever stopping on a
  // disabled radio.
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
          // Wrapped (large Dynamic Type) rows need a visible gutter between
          // the pill rows/columns; single-row geometry stays pixel-identical.
          gap: wrapLarge ? theme.spacing.xxs : 0,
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
        const optionDisabled = segmentDisabled(option);
        // Roving tabindex needs exactly one tab stop (see `tabStopIndex`):
        // the selected segment, or the first enabled one when nothing
        // enabled is selected, so the group stays reachable and arrows can
        // select. A per-option disabled segment is never that stop.
        const tabbable = i === tabStopIndex && !optionDisabled;
        return (
          <Pressable
            key={option.value}
            ref={(r) => {
              segmentRefs.current[i] = r;
            }}
            onPress={() => {
              // Guarded here as well as by `disabled`: a per-option disabled
              // segment must never reach `onChange`, whatever drives the press.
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
                      // APG radio pattern: arrows wrap around the ends and
                      // skip per-option disabled segments. Only the
                      // horizontal pair flips under RTL — the flex row
                      // mirrors there, so index+1 renders to the LEFT of
                      // the focused segment and ArrowRight must travel
                      // visually rightwards (to index-1). Vertical arrows,
                      // Home and End are direction-agnostic and unchanged.
                      // `isRTL` is read at handler time, not render time.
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
            // `selected`, `checked` *and* `disabled`. The disabled flag was
            // missing, so a greyed-out range picker announced four live
            // options and a screen-reader user could not tell it was inert.
            // `checked` mirrors `selected` for Android: TalkBack reads
            // `isChecked`/`isCheckable` for the radio class, while
            // `selected` alone maps only to `isSelected`, so no segment
            // announced as checked. Harmless on iOS/web (web already carries
            // `aria-checked` above).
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
                  ? optionDisabled
                    ? theme.colors.surfacePressed
                    : selectedFill(theme)
                  : 'transparent',
                // Selected segment gets a 1.5pt accent border: `accent`
                // clears ~4.8:1 on the light sunken track where the old
                // hairline `border` was ~1.1:1 (invisible in sunlight).
                // Every segment reserves the same 1.5pt (transparent when
                // unselected) so selection never shifts layout.
                borderWidth: 1.5,
                borderColor: selected ? theme.colors.accent : 'transparent',
              },
              // The track always rests on `surfaceSunken`, so the pressed/
              // hover wash is `surfacePressedSunken` — the further-stepped
              // tone `ListRow` picks on a sunken surface. `surfacePressed`
              // is ~1.04:1 (light) / ~1.19:1 (dark) against `surfaceSunken`
              // (tokens.ts), so pressing an unselected segment showed no
              // fill change at all in light theme, and pressing the
              // selected segment flashed a neutral fill that read as
              // unselected; the sunken step makes the press visible in
              // both cases. The label darkens on exactly those states
              // (children-as-function below): on this deeper fill the
              // resting inks fall under AA in light — `accent` 3.73:1,
              // `textTertiary` 3.92:1 for the 13px caption — so the fill
              // that exists for track visibility must not be paid for
              // with the label. Ratios pinned in `Controls.test.tsx`.
              pressed && !optionDisabled
                ? { backgroundColor: theme.colors.surfacePressedSunken }
                : hovered && !optionDisabled && !selected
                  ? { backgroundColor: theme.colors.surfacePressedSunken }
                  : null,
              // Web keyboard focus: the same accent outline `Button` shows,
              // so focus is visible on the radio the keyboard lands on.
              focused && !optionDisabled
                ? {
                    outlineColor: theme.colors.accent,
                    outlineWidth: 2,
                    outlineStyle: 'solid' as const,
                  }
                : null,
            ]}
          >
            {/* Children-as-function (the `Chip` precedent in Display.tsx):
                the label ink must follow the pressed/hovered fill above,
                which only this callback can see. On the pressed fill the
                resting inks fail AA in light (`accent` #5C7500 on
                `surfacePressedSunken` #D9D9DE = 3.73:1; `textTertiary`
                3.92:1), and on web `hovered` is held indefinitely while
                the user reads before clicking — a reading state, not a
                transient. So while the segment sits on
                `surfacePressedSunken` (pressed, or hovered while
                unselected) the label steps to an ink that clears 4.5:1
                on that fill in BOTH themes: the selected label to
                `accentPressed` (light 5.35:1, dark 9.36:1 — via a style
                colour, which `Text` applies after its tone base, so no
                new tone is needed) and the unselected label to
                `textSecondary` (5.50:1 / 5.55:1). A hovered *selected*
                segment keeps its `selectedSubtle` fill, where `accent`
                already clears 4.5:1 (4.62:1 light), so it does not
                darken. Only this segment's label subtree re-renders on
                press/hover; the resting tones are unchanged. */}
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
 * Two-letter monogram for a label. Mirrors `VendorLogo.initialsFor`
 * (`lib/catalog/vendorLogos` normalisation): a leading `~` variant prefix is
 * stripped and the rest splits on every non-alphanumeric run, so
 * `~aion-labs`, `aion/labs` and `my_key_name` all derive two real initials
 * instead of leaving the `~`/`_` glued to the first token (the old
 * `/[\s/:.-]+/` split). One deliberate widening vs the vendor copy: non-ASCII
 * code points (accented/CJK letters and emoji) stay word characters rather
 * than splitting away, so an emoji-led member name keeps its glyph whole —
 * `Array.from` below takes the first full code point, never a lone UTF-16
 * surrogate. ASCII behaviour is identical either way, which is all vendor
 * slugs contain.
 */
function initialsForLabel(label: string): string {
  const clean = label.trim().replace(/^~/, '');
  const parts: string[] = [];
  let current = '';
  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWordChar =
      (cp >= 0x30 && cp <= 0x39) || // 0-9
      (cp >= 0x41 && cp <= 0x5a) || // A-Z
      (cp >= 0x61 && cp <= 0x7a) || // a-z
      cp >= 0x80; // accented/CJK letters, emoji: word characters, not separators
    if (isWordChar) {
      current += ch;
    } else if (current) {
      parts.push(current);
      current = '';
    }
  }
  if (current) parts.push(current);
  return parts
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
  // minHeight, never height: at 2.0x Dynamic Type the two-line title/subtitle
  // must grow the row instead of clipping inside a fixed box.
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 56 },
  rowCompact: { minHeight: 44 },
  main: { flex: 1, minWidth: 0 },
  leading: { width: 36, alignItems: 'center' },
  // Internal affordances only (chevron, external glyph): a fixed 16pt slot so
  // the glyph column lines up between rows. Caller-supplied `trailing` must
  // NOT use this — a ~64pt Chip or ~76pt sm Button in a 16pt-minded slot
  // squeezed the title/value columns beside it.
  trailing: { minWidth: 16, alignItems: 'flex-end', flexShrink: 0 },
  // Caller-supplied trailing shrink-wraps its content (no width/minWidth),
  // so the `main` flex column and the capped value column yield real space
  // to it instead of ellipsizing against a phantom slot.
  trailingCaller: { flexShrink: 0 },
  // Was a hard 140pt cap, which truncated long values at large type sizes.
  // The value now wraps to 2 lines instead of ellipsizing, and the column
  // is capped at 45% of the row so the title column always keeps the
  // majority of the width at 2.0x Dynamic Type.
  trailingValue: { alignItems: 'flex-end', flexShrink: 1, minWidth: 0, maxWidth: '45%' },
});
