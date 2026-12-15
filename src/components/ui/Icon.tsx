/**
 * Icons: SF Symbols on iOS, Material Symbols on Android/web, via
 * `expo-symbols`. Names were checked against the shipped symbol tables —
 * a nonexistent name is a silent blank at runtime, not a compile error.
 * The catalogue holds only names with a production caller.
 *
 * Icons are decorative by default; the carrying control owns the label.
 * Accessibility props live on the owned wrapper `View`, not on
 * `SymbolView`, whose web/Android implementation drops them. Pass
 * `accessibilityLabel` only when the icon is its control's sole content.
 *
 * Per-row glyphs avoid `SymbolView`'s per-instance font load: `copy`
 * renders as a static filled path, `chevron`/`check`/`close`/`external`
 * dispatch unlabelled to static strokes (the `Row*` family below), and
 * labelled icons keep `SymbolView` so their name is not dropped.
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
 * The Material `content_copy` fill path. `copy` is absent from `ICONS`:
 * it is a fill, not a stroke, so it never reaches `SymbolView`.
 */
const COPY_PATH =
  'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z';

/**
 * Static stroke paths behind the `Row*` family, shared with `Icon`'s
 * unlabelled dispatch so both renderings of a concept cannot drift.
 */
const CHEVRON_PATH = 'M9 4.5L16.5 12L9 19.5';
const CHECK_PATH = 'M4.5 12.5l5 5L19.5 6.5';
const CLOSE_PATH = 'M6 6l12 12M18 6L6 18';
const EXTERNAL_PATH =
  'M14 4h6v6M20 4L11 13M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5';

/** Names with a static stroke path for unlabelled `Icon`. */
const STATIC_ROW_PATHS: Partial<Record<IconName, string>> = {
  chevron: CHEVRON_PATH,
  check: CHECK_PATH,
  close: CLOSE_PATH,
  external: EXTERNAL_PATH,
};

/** Static-row names that mirror under RTL. */
const STATIC_ROW_FLIP_RTL: ReadonlySet<IconName> = new Set(['chevron', 'external']);

const ICONS: Record<Exclude<IconName, 'copy'>, IconSpec> = {
  usage: { ios: 'chart.bar.fill', android: 'bar_chart' },
  keys: { ios: 'key.fill', android: 'key' },
  search: { ios: 'magnifyingglass', android: 'search' },
  add: { ios: 'plus', android: 'add' },
  delete: { ios: 'trash', android: 'delete' },
  warning: { ios: 'exclamationmark.triangle.fill', android: 'warning' },
  lock: { ios: 'lock.fill', android: 'lock' },
  external: { ios: 'arrow.up.right.square', android: 'open_in_new' },
  chevron: { ios: 'chevron.right', android: 'chevron_right' },
  info: { ios: 'info.circle.fill', android: 'info' },
  key: { ios: 'key.horizontal.fill', android: 'key' },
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
  const resolved = color ?? TONE_MAP[tone](theme);

  // Unlabelled per-row glyphs use their static stroke path (no font load).
  // A label keeps `SymbolView` — the static renderer is always decorative.
  const staticRowPath = accessibilityLabel ? undefined : STATIC_ROW_PATHS[name];
  const flipStaticRow =
    staticRowPath !== undefined && STATIC_ROW_FLIP_RTL.has(name) && I18nManager.isRTL;

  // Decorative by default. These props sit on the wrapper because
  // `SymbolView` forwards none of them on web/Android.
  return (
    <View
      style={[styles.icon, flipStaticRow ? styles.rowChevronRtl : null, style]}
      accessibilityElementsHidden={!accessibilityLabel}
      importantForAccessibility={accessibilityLabel ? 'yes' : 'no-hide-descendants'}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole={accessibilityLabel ? 'image' : undefined}
      {...(!accessibilityLabel && Platform.OS === 'web'
        ? ({ 'aria-hidden': true } as Record<string, unknown>)
        : null)}
    >
      {name === 'copy' ? (
        // Static filled path, no font load; same wrapper semantics as below.
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d={COPY_PATH} fill={resolved} />
        </Svg>
      ) : staticRowPath !== undefined ? (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path
            d={staticRowPath}
            fill="none"
            stroke={resolved}
            strokeWidth={2.4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      ) : (
        <SymbolView
          name={ICONS[name]}
          size={size}
          tintColor={resolved}
          type="hierarchical"
          fallback={null}
        />
      )}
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
 * One static-SVG stroke glyph behind the `Row*` family: no font load or
 * second commit per row. Always decorative; `flipInRTL` glyphs mirror
 * under RTL here, so callers must not flip them themselves.
 */
function StaticGlyph({
  d,
  size = 16,
  tone = 'tertiary',
  color,
  style,
  flipInRTL = false,
}: RowChevronProps & { d: string; flipInRTL?: boolean }) {
  const theme = useTheme();
  const resolved = color ?? TONE_MAP[tone](theme);

  return (
    <View
      style={[
        styles.rowChevron,
        flipInRTL && I18nManager.isRTL ? styles.rowChevronRtl : null,
        style,
      ]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
    >
      <Svg width={size} height={size} viewBox="0 0 24 24">
        <Path
          d={d}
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

/** Disclosure chevron for per-row glyphs. Flipped under RTL here. */
export function RowChevron(props: RowChevronProps) {
  return <StaticGlyph {...props} d={CHEVRON_PATH} flipInRTL />;
}

/** The static check stroke (Settings capability/fact rows, selected states). */
export function RowCheck(props: RowChevronProps) {
  return <StaticGlyph {...props} d={CHECK_PATH} />;
}

/** The static close stroke (clear/dismiss affordances in repeated rows). */
export function RowClose(props: RowChevronProps) {
  return <StaticGlyph {...props} d={CLOSE_PATH} />;
}

/**
 * The static external-link stroke. Flipped under RTL, like `RowChevron`.
 */
export function RowExternal(props: RowChevronProps) {
  return <StaticGlyph {...props} d={EXTERNAL_PATH} flipInRTL />;
}

const styles = StyleSheet.create({
  icon: { flexShrink: 0 },
  rowChevron: { flexShrink: 0, justifyContent: 'center' },
  rowChevronRtl: { transform: [{ scaleX: -1 }] },
});
