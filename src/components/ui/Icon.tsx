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
 *
 * The accessibility props live on an owned wrapper `View`, not on
 * `SymbolView`: expo-symbols' web/Android implementation destructures only
 * name/size/tintColor/style/fallback and silently drops every accessibility
 * prop, rendering the glyph as a live private-use text node. Hiding and
 * labelling therefore have to happen on an ancestor this file controls (the
 * wrapper also carries the web-only `aria-hidden` spread, which
 * `accessibilityElementsHidden` does not map to).
 *
 * Row chevrons are the exception that proves the split: `RowChevron` below is
 * a static SVG stroke, not a `SymbolView`. On Android each `SymbolView`
 * mounts empty, async-loads its font in an effect and re-renders on landing —
 * per instance — so a dozen chart-row chevrons mounted together paid a dozen
 * effect+promise+commit cycles during the data-land cluster. Standalone
 * icons keep `SymbolView`; per-row disclosure glyphs use `RowChevron`.
 */

import { SymbolView, type AndroidSymbol, type SFSymbol } from 'expo-symbols';
import {
  I18nManager,
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Svg, { Path } from 'react-native-svg';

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

  // Decorative by default: the control around it carries the label. These
  // props sit on the wrapper because `SymbolView` forwards none of them on
  // web/Android (see the file header); the wrapper also carries the web
  // `aria-hidden` spread, since RNW does not map the native hiding props.
  return (
    <View
      style={[styles.icon, style]}
      accessibilityElementsHidden={!accessibilityLabel}
      importantForAccessibility={accessibilityLabel ? 'yes' : 'no-hide-descendants'}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole={accessibilityLabel ? 'image' : undefined}
      {...(!accessibilityLabel && Platform.OS === 'web'
        ? ({ 'aria-hidden': true } as Record<string, unknown>)
        : null)}
    >
      <SymbolView
        name={spec}
        size={size}
        tintColor={resolved}
        type="hierarchical"
        fallback={null}
      />
    </View>
  );
}

export interface RowChevronProps {
  size?: number;
  tone?: TextTone;
  /** Overrides the tone with a literal colour. */
  color?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * The disclosure chevron for rows that render by the dozen (ranked bars,
 * donut legend, remedy rows). A static SVG stroke: no font load, no effect,
 * no second commit when data lands, and an exact `size` box at any scale.
 * Always decorative — the row carrying it owns the label — and flipped under
 * RTL here, so callers must not wrap it in their own scaleX flip.
 */
export function RowChevron({ size = 16, tone = 'tertiary', color, style }: RowChevronProps) {
  const theme = useTheme();
  const resolved = color ?? TONE_MAP[tone](theme);

  return (
    <View
      style={[styles.rowChevron, I18nManager.isRTL ? styles.rowChevronRtl : null, style]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
    >
      <Svg width={size} height={size} viewBox="0 0 24 24">
        <Path
          d="M9 4.5L16.5 12L9 19.5"
          fill="none"
          stroke={resolved}
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  icon: { flexShrink: 0 },
  rowChevron: { flexShrink: 0, justifyContent: 'center' },
  rowChevronRtl: { transform: [{ scaleX: -1 }] },
});
