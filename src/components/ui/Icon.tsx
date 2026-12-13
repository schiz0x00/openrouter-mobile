/**
 * Icons.
 *
 * SF Symbols on iOS, Material Symbols on Android and web, through the one API
 * `expo-symbols` exposes for both. Every name below was checked against the
 * shipped `sf-symbols-typescript` and `expo-symbols/build/android/symbols.json`
 * type lists — a name that does not exist is a runtime blank on that platform,
 * not a compile error, so the check has to happen when the names are chosen.
 *
 * Icons are decorative everywhere they are used: every control that carries an
 * icon also carries a text label or an accessibility label, so icons are marked
 * hidden from assistive technology rather than announced as noise.
 */

import { SymbolView, type AndroidSymbol, type SFSymbol } from 'expo-symbols';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';

import { useTheme } from '../../theme/ThemeProvider';
import type { TextTone } from './Text';

type IconName =
  | 'home'
  | 'usage'
  | 'models'
  | 'keys'
  | 'settings'
  | 'balance'
  | 'activity'
  | 'activityKey'
  | 'search'
  | 'refresh'
  | 'add'
  | 'delete'
  | 'warning'
  | 'lock'
  | 'copy'
  | 'external'
  | 'back'
  | 'chevron'
  | 'info'
  | 'trendUp'
  | 'trendDown'
  | 'speed'
  | 'category'
  | 'key'
  | 'check'
  | 'eye'
  | 'eye-off'
  | 'cube'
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
  home: { ios: 'house.fill', android: 'home' },
  usage: { ios: 'chart.bar.fill', android: 'bar_chart' },
  models: { ios: 'cube.fill', android: 'inventory_2' },
  keys: { ios: 'key.fill', android: 'key' },
  settings: { ios: 'gearshape.fill', android: 'settings' },
  balance: { ios: 'creditcard.fill', android: 'account_balance_wallet' },
  activity: { ios: 'list.bullet', android: 'history' },
  activityKey: { ios: 'bolt.fill', android: 'bolt' },
  search: { ios: 'magnifyingglass', android: 'search' },
  refresh: { ios: 'arrow.clockwise', android: 'refresh' },
  add: { ios: 'plus', android: 'add' },
  delete: { ios: 'trash', android: 'delete' },
  warning: { ios: 'exclamationmark.triangle.fill', android: 'warning' },
  lock: { ios: 'lock.fill', android: 'lock' },
  copy: { ios: 'doc.on.doc', android: 'content_copy' },
  external: { ios: 'arrow.up.right.square', android: 'open_in_new' },
  back: { ios: 'chevron.left', android: 'arrow_back' },
  chevron: { ios: 'chevron.right', android: 'chevron_right' },
  info: { ios: 'info.circle.fill', android: 'info' },
  trendUp: { ios: 'arrow.up.right', android: 'trending_up' },
  trendDown: { ios: 'arrow.down.right', android: 'trending_down' },
  speed: { ios: 'gauge.with.dots.needle.50percent', android: 'speed' },
  category: { ios: 'square.grid.2x2.fill', android: 'category' },
  key: { ios: 'key.horizontal.fill', android: 'key' },
  // Verified in both shipped symbol tables: sf-symbols-typescript 2.2.0 and
  // expo-symbols' symbols.json.
  check: { ios: 'checkmark', android: 'check' },
  eye: { ios: 'eye.fill', android: 'visibility' },
  'eye-off': { ios: 'eye.slash.fill', android: 'visibility_off' },
  // Material Symbols has no glyph named `cube`; `view_in_ar` is its cube
  // outline glyph and is present in symbols.json. An unverified name would
  // be a silent blank on Android, so the verified equivalent is used here
  // rather than the SF name copied across.
  cube: { ios: 'cube.fill', android: 'view_in_ar' },
  close: { ios: 'xmark', android: 'close' },
};

export type { IconName };

export interface IconProps {
  name: IconName;
  size?: number;
  tone?: TextTone | 'muted';
  /** Overrides the tone with a literal colour. */
  color?: string;
  style?: StyleProp<ViewStyle>;
  /** Set when the icon is the only content of a control. */
  accessibilityLabel?: string;
}

const TONE_MAP: Record<string, (t: ReturnType<typeof useTheme>) => string> = {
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
  muted: (t) => t.colors.textTertiary,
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
  const resolved = color ?? TONE_MAP[tone]?.(theme) ?? theme.colors.textSecondary;

  if (!spec) return null;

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
