/**
 * Text.
 *
 * Every string in the app goes through here, which is how the type scale stays
 * consistent and — more importantly — how a figure never jitters as it changes.
 *
 * The `tabular` flag on each type style maps to `fontVariant: ['tabular-nums']`.
 * Without it, a live-updating spend counter re-flows on every refresh as `1`
 * becomes `11` and the digits visibly shift, which is the single most common
 * tell of a cheap dashboard. Proportional digits are reserved for prose.
 *
 * A style that carries a `fontFamily` (`mono`) has it applied here too, so
 * the family lives in the token rather than as an inline override at the call
 * sites that remembered it — every other use of `variant="mono"` rendered
 * code-aligned text in a proportional font.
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

/**
 * iOS Bold Text weight bumps. RN applies no bold trait to custom-sized text,
 * so the OS accommodation is applied here as weight bumps rather than in the
 * tokens (raw `RNText` borrowers of token metrics keep OS-independent
 * metrics). `600` steps only to `700` — where `700` itself goes to `800` —
 * so already-strong styles do not overshoot the heaviest tier and the
 * hierarchy stays strictly ordered at the top of the scale.
 */
const BOLD_FONT_WEIGHT: Record<string, TextStyle['fontWeight']> = {
  '400': '600',
  '500': '700',
  '600': '700',
  '700': '800',
};

/**
 * The base style (metrics + family + tone colour) is fully determined by
 * (theme, variant, tone, tabular, boldText), and thousands of `Text` nodes
 * stay mounted across the five tabs — so it is built once per theme and
 * reused by reference rather than constructed fresh for every node on every
 * render (a parent
 * re-render — poll flip, search keystroke, scrub tick — used to allocate one
 * 6-field object per leaf). The array around it still allocates when a caller
 * style is present, which is unavoidable; the saving is the object construct,
 * and identical refs let RN's style diffing skip unchanged leaves. Bounded:
 * variants × tones × tabular × boldText per theme. `center` is not part of
 * the key — it stays the `StyleSheet`-registered entry below, like `tabular`/`uppercase`
 * as conditionals (keyed here only because the resolved flag is already paid
 * for, and it keeps the entry honest about everything the base was built from).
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
  // `tabular ?? scale.tabular` already resolves the token default, so the
  // render condition is this alone: an explicit `tabular={false}` on a
  // tabular-by-default style (`mono`) must be able to turn figures off.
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
