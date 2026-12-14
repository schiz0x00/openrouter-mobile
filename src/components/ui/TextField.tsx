/**
 * The one text field.
 *
 * Until this primitive existed, every form screen carried its own byte-identical
 * `Field` (label/hint/error) and `inputChrome` copy, plus three divergent
 * one-offs (connect's secret row, activity's fixed-height input, the models
 * search bar with no border at all) — and none of them reacted to focus, so
 * neither keyboard nor switch-control users could see which field was active.
 *
 * Contract:
 *   - Focus is visible: the border goes accent on focus, danger whenever an
 *     error is present (error wins), warning for a local-format warning the
 *     caller flags (warning beats focus, loses to error), over the sunken
 *     fill. The cursor and
 *     selection are the accent, not the platform-default blue against a
 *     chartreuse brand, and the placeholder is `textTertiary`.
 *   - Height is a floor, never a frame: `minHeight: 48` in a growing row, so
 *     multiline text and 2.0x Dynamic Type expand the field instead of
 *     clipping inside `height: 48`.
 *   - The hint and error are composed onto the real TextInput's
 *     `accessibilityHint` (the visible label is its accessibility label), so
 *     a screen-reader user hears *why* the field is invalid in place. On web
 *     React Native Web drops `accessibilityHint`/`accessibilityState`, so
 *     the same facts ride `aria-invalid` + `aria-describedby` (pointing at
 *     whichever hint/error text renders) and, when disabled, `aria-disabled`
 *     with `tabIndex: -1` — mirroring the native composition, gated on web
 *     exactly like ToggleRow/Chip.
 *   - Inert is `disabled || editable === false` (the pending-mutation
 *     callers pass only `editable={!pending}`): natively both announce
 *     `accessibilityState.disabled` and dim the ink, so an in-flight field
 *     never reads as a live edit box. On web a merely non-editable field
 *     takes `aria-readonly` instead — its pending value stays tabbable and
 *     readable, matching `editable` semantics — while `disabled` keeps the
 *     `aria-disabled` + `tabIndex: -1` house pattern above.
 *   - Natively the visible label and hint/error hide from assistive tech
 *     (`accessibilityElementsHidden` + `no-hide-descendants`, the
 *     ToggleRow/Stat pattern): the input already announces label+hint, so
 *     leaving them exposed made VoiceOver/TalkBack speak each twice per
 *     field. On web they stay exposed — `aria-describedby` names them.
 *   - Errors announce on transition only: a ref compares the previous error
 *     string and `announceForAccessibility` fires when it changes to a new
 *     non-empty value — never per keystroke while the same error stands.
 *     On web the message rides a permanent aria-live region that is mounted
 *     (empty, visually hidden) from first render, so a null→error transition
 *     changes text in place on an already-live node and announces; a region
 *     mounted with its content would stay silent (one speech mechanism per
 *     platform, so nothing double-speaks).
 *   - The hint/error slot reserves its height: the hint's laid-out height
 *     (summed from `onTextLayout`'s per-line heights, which RN has already
 *     fontScale-scaled) becomes the slot's `minHeight`, so an error
 *     swapping in for the hint does not jump the content below the field —
 *     at 1.3x–2.0x Dynamic Type a raw dp product (lines × caption
 *     lineHeight) reserved the 1x box for a scaled line and collapsed by
 *     up to a full line on swap (the `States` `useScaledLineHeight` house
 *     rule). The capture is stored with the font scale it was laid out at
 *     and rescaled per render, so the reserve follows a mid-session
 *     font-scale change instead of freezing at first layout, and the
 *     (scale-normalized) floor only ever rises, so a rewrap cannot shrink
 *     the slot under a standing error. A field handed an `error` prop at all
 *     (`!== undefined`, even while it is still null) pre-seeds one scaled
 *     line — the guardrail name/cap fields are error-without-hint, and
 *     without the seed their first invalid blur mounted a whole caption
 *     line into the sheet; fields that never pass `error` (search) keep
 *     no reserve. The row is likewise a sunken surface context, so its
 *     eye/clear IconButtons press to the sunken pressed fill instead of
 *     washing out on the well.
 *   - Clearing returns focus to the input: the clear button takes focus on
 *     press and then unmounts with the emptied value, which would drop
 *     focus to the body/next stop (#24 — byok's provider-search local
 *     refocus, generalised here so every search field gets it). The input
 *     is re-focused (`focus()`, plus iOS accessibility focus to match the
 *     models/keys search pattern) after `onClear` fires. The caller's
 *     `inputRef` is merged with the internal handle (never chosen
 *     between), so object refs and callback refs both keep working and
 *     both get the refocus; while the field is inert (`disabled` or
 *     `editable === false`) no clear button renders at all.
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Platform,
  StyleSheet,
  TextInput,
  View,
  findNodeHandle,
  type KeyboardTypeOptions,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '../../theme/ThemeProvider';
import { IconButton } from './Button';
import { Icon } from './Icon';
import { SurfaceLevelContext } from './Surface';
import { Text } from './Text';
import { useDisplayFontScale } from './useDisplayFontScale';

interface TextFieldBaseProps {
  label?: string;
  hint?: string;
  error?: string | null;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  /** Slot under the hint/error line (e.g. connect's format-feedback row). */
  footer?: React.ReactNode;
  mono?: boolean;
  /**
   * Local-format warning (not an error): the border goes warning under the
   * error priority. The caller keeps submit policy — a warning here never
   * blocks anything by itself.
   */
  warning?: boolean;
  /**
   * Input font-size override. Credential-style fields pass 16 so the web
   * build does not focus-zoom; harmless natively. Line height stays the
   * token's.
   */
  inputFontSize?: number;
  variant?: 'field' | 'search';
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  /** Secure entry. Pair with `onSecureToggle` for the built-in reveal button. */
  secure?: boolean;
  onSecureToggle?: () => void;
  /** Label for the built-in reveal button. */
  secureToggleLabel?: string;
  multiline?: boolean;
  keyboardType?: KeyboardTypeOptions;
  autoComplete?: TextInputProps['autoComplete'];
  autoCapitalize?: TextInputProps['autoCapitalize'];
  /**
   * Search variant only: clear button shown while `value` is non-empty.
   * After it fires, focus returns to the input (the button unmounts with
   * the emptied value) — callers never need their own refocus.
   */
  onClear?: () => void;
  clearAccessibilityLabel?: string;
  disabled?: boolean;
  editable?: boolean;
  returnKeyType?: TextInputProps['returnKeyType'];
  onSubmitEditing?: TextInputProps['onSubmitEditing'];
  onFocus?: TextInputProps['onFocus'];
  onBlur?: TextInputProps['onBlur'];
  autoFocus?: boolean;
  maxLength?: number;
  /**
   * Controlled caret/selection, forwarded verbatim to the TextInput. Lets a
   * caller snapshot the caret (via `onSelectionChange`) and restore it after
   * the input is recreated — BYOK's reveal toggle, whose Sheet secure remount
   * drops the native caret with the old instance. Supplying `selection`
   * makes it controlled: the caller must feed selection changes back in or
   * the caret will not move.
   */
  selection?: { start: number; end: number };
  onSelectionChange?: TextInputProps['onSelectionChange'];
  style?: StyleProp<ViewStyle>;
  testID?: string;
  inputRef?: React.Ref<TextInput>;
}

/**
 * A visible label *is* the accessibility label. Without one, the caller must
 * say what the field is — an unlabelled input announces as "edit box" and a
 * placeholder is not a label. When a visible `label` is present it always
 * wins over a passed `accessibilityLabel` (which is ignored): the announced
 * name must contain the visible label or voice-control users saying the
 * visible words ("tap Provider key") cannot match the element (WCAG 2.5.3,
 * label-in-name). `accessibilityLabel` is for label-less fields only.
 */
export type TextFieldProps = TextFieldBaseProps &
  (
    | { label: string; accessibilityLabel?: string }
    | { label?: undefined; accessibilityLabel: string }
  );

type RevealIconName = 'eye' | 'eye-off';

export function TextField(props: TextFieldProps) {
  const {
    label,
    hint,
    error,
    leading,
    trailing,
    footer,
    mono = false,
    warning = false,
    inputFontSize,
    variant = 'field',
    value,
    onChangeText,
    placeholder,
    secure = false,
    onSecureToggle,
    secureToggleLabel,
    multiline = false,
    keyboardType,
    autoComplete,
    autoCapitalize = 'none',
    onClear,
    clearAccessibilityLabel = 'Clear text',
    disabled = false,
    editable,
    returnKeyType,
    onSubmitEditing,
    onFocus,
    onBlur,
    autoFocus,
    maxLength,
    selection,
    onSelectionChange,
    style,
    testID,
    inputRef,
  } = props;
  // Label-in-name: a visible label is the announced name, always. A
  // divergent `accessibilityLabel` passed beside it is ignored (see the
  // props type) — reserved for label-less fields, where it is the only name.
  const accessibilityLabel =
    label ?? ('accessibilityLabel' in props ? props.accessibilityLabel : undefined);
  const theme = useTheme();
  const [focused, setFocused] = useState(false);

  // The hint/error slot's height reserve, in scaled dp per render: the
  // hint's laid-out height, summed from `onTextLayout`'s per-line heights.
  // RN scales the real caption line box with `fontScale` but never scales
  // a dp style value, so a lines × raw-caption-lineHeight product reserved
  // the 1x box at large Dynamic Type — swapping in a one-line error
  // collapsed the slot by up to a full scaled line, precisely for the
  // large-type users the reserve exists for (the `States.tsx`
  // `useScaledLineHeight` rule; the `Controls.tsx` `Segmented` precedent
  // for reading the shared scale). A line without a usable height falls
  // back to the scaled caption lineHeight. The capture is stored with
  // the font scale it was laid out at and rescaled per render below, so
  // it follows a mid-session scale change instead of freezing at first
  // layout (a bare first-capture dp height would), and the
  // scale-normalized floor only ever rises: a narrower rewrap
  // (rotation/split-screen) raises the reserve to the hint's new height,
  // and a wider rewrap cannot shrink it under a standing error.
  const fontScaleValue = useDisplayFontScale();
  const fontScale = Number.isFinite(fontScaleValue) && fontScaleValue > 0 ? fontScaleValue : 1;
  const scaledCaptionLineHeight = theme.type.caption.lineHeight * fontScale;
  const [hintHeightReserve, setHintHeightReserve] = useState<{
    height: number;
    scale: number;
  } | null>(null);
  const captureHintHeight = (event: { nativeEvent: { lines: readonly { height?: number }[] } }) => {
    const lines = event.nativeEvent.lines;
    if (lines.length > 0) {
      const total = lines.reduce(
        (sum, line) =>
          sum +
          (typeof line.height === 'number' && line.height > 0
            ? line.height
            : scaledCaptionLineHeight),
        0
      );
      setHintHeightReserve((current) => {
        if (current == null) return { height: total, scale: fontScale };
        // Compare scale-normalized heights: a pure font-scale change
        // re-lays the same lines at a new total, which must rescale the
        // reserve (below), not raise the floor.
        return total / fontScale > current.height / current.scale
          ? { height: total, scale: fontScale }
          : current;
      });
    }
  };
  // Error-without-hint fields (the guardrail name/cap fields) never mount
  // a hint to capture from, so a bare first-wins capture left them with
  // no reserve at all and the slot jumped a full line on the first
  // invalid blur. A caller that hands this field an `error` prop at all
  // — `null` while valid counts, omitted/`undefined` does not — pre-seeds
  // one scaled line until a real hint capture replaces it; the slot
  // renders at that reserve even while empty, which is what stops the
  // jump. Search fields never pass `error` and keep zero reserve.
  const slotMinHeight =
    hintHeightReserve != null
      ? hintHeightReserve.height * (fontScale / hintHeightReserve.scale)
      : error !== undefined
        ? scaledCaptionLineHeight
        : undefined;

  // The input ref is merged, never chosen between: the internal handle
  // below is what the clear-refocus drives, so it must be populated for
  // every caller shape the type allows (`React.Ref<TextInput>` is an
  // object ref, a callback ref, or null). A merged callback stores the
  // node internally and forwards it to the caller's ref — function refs
  // are called (with `null` on detach, as React would), object refs get
  // `.current` assigned. Choosing instead left the internal handle
  // permanently null for callback-ref callers, so their Clear silently
  // never refocused.
  const internalInputRef = useRef<TextInput>(null);
  const mergedInputRef = useCallback(
    // eslint-disable-next-line react-hooks/immutability -- the callback only ever runs as React's ref attachment after commit (the States.tsx `withFirstTextRef` capture precedent): forwarding the node to the caller's callback ref is React's own ref protocol, never a render-phase mutation
    (node: TextInput | null) => {
      internalInputRef.current = node;
      if (typeof inputRef === 'function') {
        (inputRef as (instance: TextInput | null) => void)(node);
      } else if (inputRef && typeof inputRef === 'object') {
        // eslint-disable-next-line react-hooks/immutability -- assigning a caller object ref's `current` from a ref callback is the one mutation React itself performs on that object; `useCallback` hides that context from the rule
        (inputRef as { current: TextInput | null }).current = node;
      }
    },
    [inputRef]
  );

  // Clearing unmounts the clear button itself (#24): land focus back on the
  // still-mounted input instead of dropping it to the body. Mirrors the
  // models/keys search pattern — native focus, plus iOS accessibility
  // focus so VoiceOver lands on the emptied field too. Best-effort: a
  // detached/test-renderer node has no focus target.
  const refocusInput = useCallback(() => {
    // Read at press time, not render time: refs are assigned in the commit
    // phase, after the render that mounted the input.
    const node = internalInputRef.current;
    if (node == null) return;
    try {
      node.focus?.();
      if (Platform.OS === 'ios') {
        const target = findNodeHandle(node as never) ?? node;
        if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
      }
    } catch {
      // Focus is best-effort only.
    }
  }, []);

  // Announce the error on string transition only (see the header contract).
  // Seeded from the first-render error: an error already present at mount
  // (derived from server state, before the user edits anything) is not a
  // transition and must never be announced as one — the reader is greeted
  // with an error for a field they have not touched.
  const previousError = useRef<string | null>(error ?? null);
  useEffect(() => {
    const current = error ?? null;
    if (current && current !== previousError.current && Platform.OS !== 'web') {
      AccessibilityInfo.announceForAccessibility(current);
    }
    previousError.current = current;
  }, [error]);

  const isSearch = variant === 'search';
  const borderColor = error
    ? theme.colors.danger
    : warning
      ? theme.colors.warning
      : focused
        ? theme.colors.accent
        : isSearch
          ? theme.colors.borderStrong
          : theme.colors.borderStrong;
  // Inert = `disabled` OR non-editable. Every pending-mutation caller passes
  // `editable={!pending}` without `disabled`, so keying the announced state
  // (and the ink) on `disabled` alone announced those fields as fully
  // enabled edit boxes while typing was already rejected.
  const inert = disabled || editable === false;

  // Inert gates Clear exactly like the secure toggle below: a pending
  // caller (`editable={!pending}`) must not offer a live clear (and its
  // refocus into a non-editable input) beside an inert field.
  const showClear =
    isSearch &&
    !trailing &&
    Boolean(onClear) &&
    value.length > 0 &&
    !disabled &&
    editable !== false;
  const showSecureToggle =
    !trailing && Boolean(onSecureToggle) && !isSearch && !disabled && editable !== false;
  const revealIcon: RevealIconName = secure ? 'eye' : 'eye-off';

  // A trailing IconButton (36 native / 44 web box) taller than the text line
  // would inflate the row past the 48 floor — the search field growing on
  // its first keystroke when the clear button mounts, a secure-toggle field
  // standing permanently taller than its plain siblings, and a disabled
  // toggle field shrinking back. Dropping the row's vertical padding to
  // `xxs` while a trailing button renders keeps the row at the 48 floor on
  // both platforms (native: 36 + 2×2 < 48; web: 44 + 2×2 = 48), so the
  // field height never moves when the button appears, disappears, or is
  // suppressed by `disabled`. A caller-supplied `trailing` node counts too:
  // it renders in the same slot under the same floor.
  const hasTrailingButton = trailing != null || showSecureToggle || showClear;

  // Web description association (see the header contract): the hint/error
  // line is the only one of the two that renders, so both branches carry
  // this one id and `aria-describedby` points at whichever is on screen.
  // useId's colons are valid in an HTML id but awkward in selectors, so
  // they are stripped; the input and the text share the sanitized value.
  const descriptionId = useId().replace(/:/g, '');
  const describedById = error || hint ? descriptionId : undefined;

  // Native duplicate-stop hiding for the visible label + hint/error (see the
  // header): the input's composed label/hint carries everything natively, so
  // the visible copies hide from assistive tech off-web only — on web they
  // stay exposed because `aria-describedby` points at the hint/error node.
  const nativeDuplicateHiding =
    Platform.OS !== 'web'
      ? ({
          accessibilityElementsHidden: true,
          importantForAccessibility: 'no-hide-descendants',
        } as const)
      : null;

  const inputTextStyle = {
    flex: 1,
    minWidth: 0,
    color: inert ? theme.colors.textDisabled : theme.colors.text,
    fontSize: inputFontSize ?? (mono ? theme.type.mono.fontSize : theme.type.body.fontSize),
    lineHeight: mono ? theme.type.mono.lineHeight : theme.type.body.lineHeight,
    fontFamily: mono ? theme.type.mono.fontFamily : undefined,
    paddingVertical: theme.spacing.xxs,
    textAlignVertical: multiline ? ('top' as const) : undefined,
  };

  return (
    <View style={[{ gap: theme.spacing.xs }, style]}>
      {label ? (
        <Text variant="overline" tone="tertiary" {...nativeDuplicateHiding}>
          {label}
        </Text>
      ) : null}

      <SurfaceLevelContext.Provider value="sunken">
        <View
          style={[
            styles.row,
            {
              minHeight: theme.spacing.huge,
              borderRadius: isSearch ? theme.radius.md : theme.radius.sm,
              borderWidth: theme.hairline,
              borderColor,
              backgroundColor: theme.colors.surfaceSunken,
              paddingHorizontal: theme.spacing.md,
              paddingVertical: hasTrailingButton ? theme.spacing.xxs : theme.spacing.sm,
              gap: theme.spacing.sm,
              alignItems: multiline ? 'flex-start' : 'center',
            },
          ]}
        >
          {leading ?? (isSearch ? <Icon name="search" size={18} tone="tertiary" /> : null)}

          <TextInput
            ref={mergedInputRef}
            testID={testID}
            value={value}
            onChangeText={onChangeText}
            placeholder={placeholder}
            placeholderTextColor={theme.colors.textTertiary}
            selectionColor={theme.colors.accent}
            cursorColor={theme.colors.accent}
            secureTextEntry={secure}
            editable={editable ?? !disabled}
            multiline={multiline}
            keyboardType={keyboardType}
            autoComplete={autoComplete}
            returnKeyType={returnKeyType}
            onSubmitEditing={onSubmitEditing}
            autoFocus={autoFocus}
            maxLength={maxLength}
            selection={selection}
            onSelectionChange={onSelectionChange}
            autoCapitalize={autoCapitalize}
            autoCorrect={false}
            spellCheck={false}
            accessibilityLabel={accessibilityLabel}
            accessibilityHint={[hint, error].filter(Boolean).join(' ') || undefined}
            accessibilityState={{ disabled: inert }}
            {...(Platform.OS === 'web'
              ? ({
                  'aria-invalid': Boolean(error),
                  ...(describedById ? { 'aria-describedby': describedById } : null),
                  // `disabled` keeps the house pattern (out of tab order);
                  // a merely non-editable field takes `aria-readonly` and
                  // stays tabbable/readable, matching `editable` semantics.
                  ...(disabled
                    ? { 'aria-disabled': true, tabIndex: -1 }
                    : editable === false
                      ? { 'aria-readonly': true }
                      : null),
                } as Record<string, unknown>)
              : null)}
            onFocus={(event) => {
              setFocused(true);
              onFocus?.(event);
            }}
            onBlur={(event) => {
              setFocused(false);
              onBlur?.(event);
            }}
            style={inputTextStyle}
          />

          {trailing ??
            (showSecureToggle ? (
              <IconButton
                label={secureToggleLabel ?? (secure ? 'Show text' : 'Hide text')}
                size={36}
                disabled={disabled}
                onPress={() => onSecureToggle?.()}
              >
                <Icon name={revealIcon} size={18} tone="tertiary" />
              </IconButton>
            ) : showClear ? (
              <IconButton
                label={clearAccessibilityLabel}
                size={36}
                disabled={inert}
                onPress={() => {
                  onClear?.();
                  refocusInput();
                }}
              >
                <Icon name="close" size={16} tone="tertiary" />
              </IconButton>
            ) : null)}
        </View>
      </SurfaceLevelContext.Provider>

      {Platform.OS === 'web' ? (
        <Text accessibilityLiveRegion="polite" style={styles.srOnly} testID="textfield-live-region">
          {error ?? ''}
        </Text>
      ) : null}
      {error || hint || slotMinHeight != null ? (
        <View style={slotMinHeight != null ? { minHeight: slotMinHeight } : undefined}>
          {error ? (
            <Text
              variant="caption"
              tone="danger"
              nativeID={descriptionId}
              {...nativeDuplicateHiding}
            >
              {error}
            </Text>
          ) : (
            <Text
              variant="caption"
              tone="tertiary"
              nativeID={descriptionId}
              {...nativeDuplicateHiding}
              onTextLayout={captureHintHeight}
            >
              {hint}
            </Text>
          )}
        </View>
      ) : null}

      {footer}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row' },
  // Visually hidden but NOT display:none/visibility:hidden (which would
  // remove the live region from the accessibility tree): a 1px clipped,
  // transparent node that carries the web error announcement in place.
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    left: -9999,
    top: 0,
    opacity: 0,
    overflow: 'hidden',
  },
});
