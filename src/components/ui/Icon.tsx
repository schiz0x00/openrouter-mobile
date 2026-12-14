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
 * The same split now covers the other per-row glyphs that render by the
 * dozen — `RowCheck`, `RowClose` and `RowExternal` below (the `ListRow`
 * external-link affordance used to pay a `SymbolView` font load on every
 * settings row instance).
 *
 * `copy` is dispatched the same way inside `Icon` itself (the RowChevron
 * pattern, but a filled Path because the Material `content_copy` mark is a
 * fill, not a stroke, so the shared stroke renderer cannot draw it): it
 * renders in repeated rows (the keys list, model detail), so it must not
 * pay a per-instance font load either. `SymbolView` is reserved for the
 * standalone icons.
 *
 * The remaining per-row glyphs — `chevron`, `check`, `close`, `external` —
 * dispatch inside `Icon` to their static stroke paths the same way, but
 * ONLY when no `accessibilityLabel` is given: the static renderer is
 * always decorative, so a labelled icon keeps its `SymbolView` glyph
 * (and the wrapper's `image` role) rather than silently dropping its
 * name. Unlabelled, the glyph shares the `Row*` paths and their RTL flip
 * (chevron/external mirror here, as `RowChevron`/`RowExternal` do) — so
 * the last callers still on `Icon` (the keys header-warning chevron, the
 * BYOK provider-change chevron) stop paying a font load too.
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
/**
 * The Material `content_copy` fill path, drawn as a static SVG `Path` by
 * `Icon` (see the file header). `copy` is deliberately absent from `ICONS`:
 * it never reaches `SymbolView`.
 */
const COPY_PATH =
  'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z';

/**
 * The static stroke paths behind the `Row*` family below, shared with
 * `Icon`'s unlabelled dispatch (see the file header) so the two renderings
 * of one concept can never drift into different marks. Defined above
 * `Icon` because the dispatch table below them is what `Icon` reads.
 */
const CHEVRON_PATH = 'M9 4.5L16.5 12L9 19.5';
const CHECK_PATH = 'M4.5 12.5l5 5L19.5 6.5';
const CLOSE_PATH = 'M6 6l12 12M18 6L6 18';
const EXTERNAL_PATH =
  'M14 4h6v6M20 4L11 13M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5';

/** Names with a static stroke path `Icon` can dispatch to when unlabelled. */
const STATIC_ROW_PATHS: Partial<Record<IconName, string>> = {
  chevron: CHEVRON_PATH,
  check: CHECK_PATH,
  close: CLOSE_PATH,
  external: EXTERNAL_PATH,
};

/** Static-row names that mirror under RTL (the `StaticGlyph` flip rule). */
const STATIC_ROW_FLIP_RTL: ReadonlySet<IconName> = new Set(['chevron', 'external']);

const ICONS: Record<Exclude<IconName, 'copy'>, IconSpec> = {
  usage: { ios: 'chart.bar.fill', android: 'bar_chart' },
  // The management-key tier glyph on the connect screen (vs `key` below for
  // the inference-key tier) — a live caller, so it stays.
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
  const resolved = color ?? TONE_MAP[tone](theme);

  // Unlabelled per-row glyphs dispatch to their static stroke path (see
  // the file header): the shared `StaticGlyph` stroke treatment, drawn
  // inside this same owned wrapper so the accessibility semantics below
  // apply unchanged. A label keeps the `SymbolView` glyph — the static
  // renderer is always decorative and would drop the name.
  const staticRowPath = accessibilityLabel ? undefined : STATIC_ROW_PATHS[name];
  const flipStaticRow =
    staticRowPath !== undefined && STATIC_ROW_FLIP_RTL.has(name) && I18nManager.isRTL;

  // Decorative by default: the control around it carries the label. These
  // props sit on the wrapper because `SymbolView` forwards none of them on
  // web/Android (see the file header); the wrapper also carries the web
  // `aria-hidden` spread, since RNW does not map the native hiding props.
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
        // Static filled path, no font load (see the file header) — the
        // RowChevron pattern inside the same owned wrapper, so the
        // accessibility semantics above apply unchanged.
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

/** The shared props of every static per-row glyph (`RowChevron` family). */
export type StaticGlyphProps = RowChevronProps;

/**
 * One static-SVG stroke glyph: the shared renderer behind `RowChevron` and
 * the `RowCheck`/`RowClose`/`RowExternal` family. No font load, no effect,
 * no second commit when data lands, and an exact `size` box at any scale.
 * Always decorative — the row carrying it owns the label. `flipInRTL` glyphs
 * (chevron, external arrow) mirror themselves under RTL here, so callers
 * must not wrap them in their own scaleX flip; check/close are symmetric
 * marks and never flip.
 */
function StaticGlyph({
  d,
  size = 16,
  tone = 'tertiary',
  color,
  style,
  flipInRTL = false,
}: StaticGlyphProps & { d: string; flipInRTL?: boolean }) {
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

/**
 * The disclosure chevron for rows that render by the dozen (ranked bars,
 * donut legend, remedy rows). Flipped under RTL here, so callers must not
 * wrap it in their own scaleX flip.
 */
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
 * The static external-link stroke (`ListRow`'s leaving-the-app affordance).
 * Flipped under RTL here, like `RowChevron`: the arrow must keep pointing
 * out of the trailing edge.
 */
export function RowExternal(props: RowChevronProps) {
  return <StaticGlyph {...props} d={EXTERNAL_PATH} flipInRTL />;
}

/** Aliases under the `Static*` names the Settings screen's local glyphs used. */
export const StaticCheck = RowCheck;
export const StaticClose = RowClose;
export const StaticExternal = RowExternal;

const styles = StyleSheet.create({
  icon: { flexShrink: 0 },
  rowChevron: { flexShrink: 0, justifyContent: 'center' },
  rowChevronRtl: { transform: [{ scaleX: -1 }] },
});
