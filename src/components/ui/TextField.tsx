/**
 * The one text field. Contract:
 *   - Border: danger (error) > warning > accent (focus) > borderStrong;
 *     minHeight 48 is a floor, so multiline/large type grow the field.
 *   - The visible label is the input's accessibility label; hint+error are
 *     composed onto `accessibilityHint`. Natively the visible copies hide
 *     from assistive tech (the input already announces them); on web they
 *     stay exposed and ride `aria-invalid`/`aria-describedby` instead.
 *   - Inert is `disabled || editable === false`: native announces disabled
 *     and dims ink; web `disabled` takes `aria-disabled` + tabIndex -1,
 *     while merely non-editable takes `aria-readonly` and stays tabbable.
 *   - Errors announce on string transition only (native), seeded silent at
 *     mount; on web a permanently mounted sr-only live region carries them.
 *   - The hint/error slot reserves the hint's laid-out height as its
 *     minHeight (rescaled with font scale, floor only rises), pre-seeded
 *     at one scaled line when an `error` prop is supplied at all, so an
 *     error swap never jumps content below. Search fields (no `error`
 *     prop) keep no reserve.
 *   - Clear refocuses the input after firing (the button unmounts with the
 *     emptied value); the caller's `inputRef` is merged with the internal
 *     handle, never chosen between. No clear/secure button renders inert.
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
  /** Local-format warning: warning border, below error in priority. */
  warning?: boolean;
  /** Font-size override (16 on credential fields stops web focus-zoom). */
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
  /** Search variant: clear button while `value` is non-empty; refocuses after. */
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
   * Controlled caret, forwarded verbatim. Supplying it makes selection
   * controlled: feed `onSelectionChange` back in or the caret will not move.
   */
  selection?: { start: number; end: number };
  onSelectionChange?: TextInputProps['onSelectionChange'];
  style?: StyleProp<ViewStyle>;
  testID?: string;
  inputRef?: React.Ref<TextInput>;
}

/**
 * A visible label is the accessibility label (label-in-name): it always
 * wins over a passed `accessibilityLabel`, which is for label-less fields.
 */
export type TextFieldProps = TextFieldBaseProps &
  (
    | { label: string; accessibilityLabel?: string }
    | { label?: undefined; accessibilityLabel: string }
  );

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
  const accessibilityLabel =
    label ?? ('accessibilityLabel' in props ? props.accessibilityLabel : undefined);
  const theme = useTheme();
  const [focused, setFocused] = useState(false);

  // Hint-height reserve: RN fontScale-scales real line boxes but never dp
  // values, so capture the hint's laid-out height with its scale and
  // rescale per render. Lines without a usable height fall back to the
  // scaled caption lineHeight. The scale-normalized floor only rises.
  // `useDisplayFontScale` already returns a sanitized (>0, finite) scale.
  const fontScale = useDisplayFontScale();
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
        return total / fontScale > current.height / current.scale
          ? { height: total, scale: fontScale }
          : current;
      });
    }
  };
  // Error-without-hint fields never mount a hint to capture from, so a
  // supplied `error` prop (even null) pre-seeds one scaled line; fields
  // that never pass `error` (search) keep no reserve.
  const slotMinHeight =
    hintHeightReserve != null
      ? hintHeightReserve.height * (fontScale / hintHeightReserve.scale)
      : error !== undefined
        ? scaledCaptionLineHeight
        : undefined;

  // Merge, never choose between, internal and caller refs: the internal
  // handle drives clear-refocus and must be populated for callback refs too.
  const internalInputRef = useRef<TextInput>(null);
  const mergedInputRef = useCallback(
    // eslint-disable-next-line react-hooks/immutability -- ref callback forwarding is React's own ref protocol
    (node: TextInput | null) => {
      internalInputRef.current = node;
      if (typeof inputRef === 'function') {
        (inputRef as (instance: TextInput | null) => void)(node);
      } else if (inputRef && typeof inputRef === 'object') {
        // eslint-disable-next-line react-hooks/immutability -- ref callback assigning `.current` is React's own ref protocol
        (inputRef as { current: TextInput | null }).current = node;
      }
    },
    [inputRef]
  );

  // Clearing unmounts the clear button; land focus (and iOS accessibility
  // focus) back on the still-mounted input. Best-effort.
  const refocusInput = useCallback(() => {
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

  // Announce on transition to a new non-empty error only; seeded from the
  // mount error so a pre-existing error is not announced as a transition.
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
        : theme.colors.borderStrong;
  const inert = disabled || editable === false;

  const showClear =
    isSearch &&
    !trailing &&
    Boolean(onClear) &&
    value.length > 0 &&
    !disabled &&
    editable !== false;
  const showSecureToggle =
    !trailing && Boolean(onSecureToggle) && !isSearch && !disabled && editable !== false;
  const revealIcon = secure ? 'eye' : 'eye-off';

  // A trailing button taller than the text line would inflate the row past
  // the 48 floor; dropping vertical padding to `xxs` while one renders
  // keeps the height fixed on both platforms.
  const hasTrailingButton = trailing != null || showSecureToggle || showClear;

  const descriptionId = useId().replace(/:/g, '');
  const describedById = error || hint ? descriptionId : undefined;

  // Native: hide the visible label/hint/error (the input announces them
  // composed). Web: keep exposed — `aria-describedby` names the hint/error.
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
          <Text
            variant="caption"
            tone={error ? 'danger' : 'tertiary'}
            nativeID={descriptionId}
            {...nativeDuplicateHiding}
            {...(error ? null : { onTextLayout: captureHintHeight })}
          >
            {error || hint}
          </Text>
        </View>
      ) : null}

      {footer}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row' },
  // Visually hidden but still in the accessibility tree (a live region):
  // 1px clipped/transparent, never display:none.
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
