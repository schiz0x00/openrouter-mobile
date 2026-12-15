/**
 * Text. Every string goes through here so the type scale stays consistent.
 * Styles with `tabular` figures use `fontVariant: ['tabular-nums']` so live
 * counters do not re-flow as digits change width; proportional digits are
 * reserved for prose. A style carrying `fontFamily` (`mono`) has it applied
 * here, so the family lives in the token, not at call sites.
 */

import React, { forwardRef } from 'react';
import {
  StyleSheet,
  Text as RNText,
  type StyleProp,
  type TextProps,
  type TextStyle,
} from 'react-native';

import { useBoldText, useTheme } from '../../theme/ThemeProvider';
import type { Theme, ThemeColors, TypeStyle } from '../../theme/tokens';

export type TextTone =
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'disabled'
  | 'accent'
  | 'danger'
  | 'success'
  | 'warning'
  | 'info'
  | 'onAccent';

const TONE_COLOR: Record<TextTone, keyof ThemeColors> = {
  primary: 'text',
  secondary: 'textSecondary',
  tertiary: 'textTertiary',
  disabled: 'textDisabled',
  accent: 'accent',
  danger: 'danger',
  success: 'success',
  warning: 'warning',
  info: 'info',
  onAccent: 'onAccent',
};

/** iOS Bold Text weight bumps (RN applies no bold trait to custom-sized text).
 * Kept here, not in the tokens, so raw `RNText` borrowers keep
 * OS-independent metrics. `600` steps only to `700`. */
const BOLD_FONT_WEIGHT: Record<string, TextStyle['fontWeight']> = {
  '400': '600',
  '500': '700',
  '600': '700',
  '700': '800',
};

/**
 * The base style is fully determined by (theme, variant, tone, tabular,
 * boldText) and thousands of `Text` nodes stay mounted across the tabs, so
 * it is built once per theme and reused by reference — a parent re-render
 * must not allocate one object per leaf. `center` stays a conditional
 * StyleSheet entry below, not part of the key.
 */
const baseStyleCache = new WeakMap<Theme, Map<string, TextStyle>>();

function baseStyleFor(theme: Theme, key: string, make: () => TextStyle): TextStyle {
  let perTheme = baseStyleCache.get(theme);
  if (!perTheme) {
    perTheme = new Map();
    baseStyleCache.set(theme, perTheme);
  }
  const cached = perTheme.get(key);
  if (cached) return cached;
  const built = make();
  perTheme.set(key, built);
  return built;
}

export interface AppTextProps extends TextProps {
  variant?: TypeStyle;
  tone?: TextTone;
  /** Force tabular figures on a prose style (e.g. a number inside a sentence). */
  tabular?: boolean;
  /** Centre the text. */
  center?: boolean;
  style?: StyleProp<TextStyle>;
}

export const Text = forwardRef<RNText, AppTextProps>(function Text(
  { variant = 'body', tone = 'primary', tabular, center, style, ...rest },
  ref
) {
  const theme = useTheme();
  const boldText = useBoldText();
  const scale = theme.type[variant];
  // `??` (not `||`) so an explicit `tabular={false}` can turn figures off on
  // a tabular-by-default style such as `mono`.
  const useTabular = tabular ?? scale.tabular;
  // Only `mono` carries a family today; the other styles have no such key.
  const fontFamily = 'fontFamily' in scale ? scale.fontFamily : undefined;

  const base = baseStyleFor(
    theme,
    `${variant}|${tone}|${useTabular ? 1 : 0}|${boldText ? 1 : 0}`,
    () => ({
      fontSize: scale.fontSize,
      lineHeight: scale.lineHeight,
      fontWeight: boldText
        ? (BOLD_FONT_WEIGHT[String(scale.fontWeight)] ?? scale.fontWeight)
        : scale.fontWeight,
      letterSpacing: scale.letterSpacing,
      fontFamily,
      color: theme.colors[TONE_COLOR[tone]],
    })
  );

  return (
    <RNText
      ref={ref}
      {...rest}
      style={[
        base,
        useTabular ? styles.tabular : null,
        variant === 'overline' ? styles.uppercase : null,
        center ? styles.center : null,
        style,
      ]}
    />
  );
});

const styles = StyleSheet.create({
  tabular: { fontVariant: ['tabular-nums'] },
  uppercase: { textTransform: 'uppercase' },
  center: { textAlign: 'center' },
});
