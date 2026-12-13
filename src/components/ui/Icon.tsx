/**
 * Icons.
 *
 * SF Symbols on iOS, Material Symbols on Android and web, through the one API
 * `expo-symbols` exposes for both. Every name below was checked against the
 * shipped `sf-symbols-typescript` and `expo-symbols/build/android/symbols.json`
 * type lists — a name that does not exist is a runtime blank on that platform,
 * not a compile error, so the check has to happen when the names are chosen.
 *
 * The catalogue is deliberately only the names with a production caller.
 * Tab-bar glyphs are NOT here: the tab bar owns them via
 * `NativeTabs.Trigger.Icon` (SF `cube.fill` / Material `box` for Models —
 * converging the in-body catalogue on that pair previously left three
 * divergent Android "models" glyphs, `inventory_2` and `view_in_ar`
 * included, for one concept).
 *
 * Icons are decorative everywhere they are used by default: every control
 * that carries an icon also carries a text label or an accessibility label,
 * so icons are marked hidden from assistive technology rather than announced
 * as noise. Pass `accessibilityLabel` only when the icon is the sole content
 * of its control.
 */

import { SymbolView, type AndroidSymbol, type SFSymbol } from 'expo-symbols';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';

import { useTheme } from '../../theme/ThemeProvider';
import type { TextTone } from './Text';

type IconName =
  | 'usage'
  | 'keys'
  | 'search'
  | 'add'
  | 'delete'
  | 'warning'
  | 'lock'
  | 'copy'
  | 'external'
  | 'chevron'
  | 'info'
  | 'key'
  | 'check'
  | 'eye'
  | 'eye-off'
  | 'close';

interface IconSpec {
  ios: SFSymbol;
  android: AndroidSymbol;
}

/**
 * The name map. iOS gets the SF Symbol, Android gets its Material equivalent
 * so the app reads as native on both rather than as an iOS app with Android
 * glyphs or vice versa.
 */
const ICONS: Record<IconName, IconSpec> = {
  usage: { ios: 'chart.bar.fill', android: 'bar_chart' },
  // The management-key tier glyph on the connect screen (vs `key` below for
  // the inference-key tier) — a live caller, so it stays.
  keys: { ios: 'key.fill', android: 'key' },
  search: { ios: 'magnifyingglass', android: 'search' },
  add: { ios: 'plus', android: 'add' },
  delete: { ios: 'trash', android: 'delete' },
  warning: { ios: 'exclamationmark.triangle.fill', android: 'warning' },
  lock: { ios: 'lock.fill', android: 'lock' },
  copy: { ios: 'doc.on.doc', android: 'content_copy' },
  external: { ios: 'arrow.up.right.square', android: 'open_in_new' },
  chevron: { ios: 'chevron.right', android: 'chevron_right' },
  info: { ios: 'info.circle.fill', android: 'info' },
  key: { ios: 'key.horizontal.fill', android: 'key' },
  // Verified in both shipped symbol tables: sf-symbols-typescript 2.2.0 and
  // expo-symbols' symbols.json.
  check: { ios: 'checkmark', android: 'check' },
  eye: { ios: 'eye.fill', android: 'visibility' },
  'eye-off': { ios: 'eye.slash.fill', android: 'visibility_off' },
  close: { ios: 'xmark', android: 'close' },
};

export type { IconName };

export interface IconProps {
  name: IconName;
  size?: number;
  tone?: TextTone;
  /** Overrides the tone with a literal colour. */
  color?: string;
  style?: StyleProp<ViewStyle>;
  /** Set when the icon is the only content of a control. */
  accessibilityLabel?: string;
}

const TONE_MAP: Record<TextTone, (t: ReturnType<typeof useTheme>) => string> = {
  primary: (t) => t.colors.text,
  secondary: (t) => t.colors.textSecondary,
  tertiary: (t) => t.colors.textTertiary,
  disabled: (t) => t.colors.textDisabled,
  accent: (t) => t.colors.accent,
  danger: (t) => t.colors.danger,
  success: (t) => t.colors.success,
  warning: (t) => t.colors.warning,
  info: (t) => t.colors.info,
  onAccent: (t) => t.colors.onAccent,
};

export function Icon({
  name,
  size = 20,
  tone = 'secondary',
  color,
  style,
  accessibilityLabel,
}: IconProps) {
  const theme = useTheme();
  const spec = ICONS[name];
  const resolved = color ?? TONE_MAP[tone](theme);

  return (
    <SymbolView
      name={spec}
      size={size}
      tintColor={resolved}
      type="hierarchical"
      // Decorative by default: the control around it carries the label.
      fallback={null}
      style={[styles.icon, style]}
      accessibilityElementsHidden={!accessibilityLabel}
      importantForAccessibility={accessibilityLabel ? 'yes' : 'no-hide-descendants'}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole={accessibilityLabel ? 'image' : undefined}
    />
  );
}

const styles = StyleSheet.create({
  icon: { flexShrink: 0 },
});
