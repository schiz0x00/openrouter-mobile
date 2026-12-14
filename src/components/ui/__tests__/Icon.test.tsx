/**
 * Icon contracts:
 *   - `tone` resolves through the theme colour tokens; an explicit `color`
 *     overrides the tone.
 *   - Decorative by default (hidden from AT, no role/label); labelled only
 *     when `accessibilityLabel` is given (role `image`). Both live on the
 *     owned wrapper `View`, because expo-symbols' web/Android `SymbolView`
 *     forwards no accessibility props at all — the glyph node must not be
 *     carrying (and dropping) them.
 *   - Every name in the pruned catalogue renders a glyph spec.
 *   - `RowChevron` is a static SVG stroke with no `SymbolView` anywhere in
 *     its tree (no per-row Android font load), decorative, RTL-flipped.
 */

import { render } from '@testing-library/react-native';
import React from 'react';
import { I18nManager, Platform, StyleSheet } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Icon, RowChevron, type IconName } from '../Icon';

function renderIcon(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

type TreeNode = { props?: Record<string, unknown>; children?: unknown[] };

function walk(node: unknown, visit: (node: TreeNode) => void): void {
  if (!node || typeof node !== 'object') return;
  const current = node as TreeNode;
  visit(current);
  (Array.isArray(current.children) ? current.children : []).forEach((child) => walk(child, visit));
}

/** The host node expo-symbols' SymbolView renders to (carries tintColor). */
function glyphProps(root: unknown): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  walk(root, (node) => {
    if (!found && node.props && 'tintColor' in node.props) found = node.props;
  });
  return found;
}

function mustGlyphProps(root: unknown): Record<string, unknown> {
  const found = glyphProps(root);
  expect(found).not.toBeNull();
  return found ?? {};
}

/** The owned wrapper View carrying Icon's accessibility semantics. */
function wrapperProps(root: unknown): Record<string, unknown> {
  let found: Record<string, unknown> | null = null;
  walk(root, (node) => {
    if (!found && node.props && 'accessibilityElementsHidden' in node.props) found = node.props;
  });
  expect(found).not.toBeNull();
  return found ?? {};
}

function hostsOfType(root: unknown, type: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  walk(root, (node) => {
    if ((node as { type?: unknown }).type === type) found.push(node.props ?? {});
  });
  return found;
}

const KEPT_NAMES: IconName[] = [
  'usage',
  'keys',
  'search',
  'add',
  'delete',
  'warning',
  'lock',
  'copy',
  'external',
  'chevron',
  'info',
  'key',
  'check',
  'eye',
  'eye-off',
  'close',
];

describe('Icon tone resolution', () => {
  it.each([
    ['primary', (c: (typeof themes)['light']['colors']) => c.text],
    ['secondary', (c: (typeof themes)['light']['colors']) => c.textSecondary],
    ['tertiary', (c: (typeof themes)['light']['colors']) => c.textTertiary],
    ['accent', (c: (typeof themes)['light']['colors']) => c.accent],
    ['danger', (c: (typeof themes)['light']['colors']) => c.danger],
    ['success', (c: (typeof themes)['light']['colors']) => c.success],
    ['warning', (c: (typeof themes)['light']['colors']) => c.warning],
    ['info', (c: (typeof themes)['light']['colors']) => c.info],
    ['disabled', (c: (typeof themes)['light']['colors']) => c.textDisabled],
    ['onAccent', (c: (typeof themes)['light']['colors']) => c.onAccent],
  ] as const)('tone %s resolves to its theme colour', async (tone, pick) => {
    const { root } = await renderIcon(<Icon name="check" tone={tone} />);
    expect(mustGlyphProps(root).tintColor).toBe(
      pick(themes.light.colors) === mustGlyphProps(root).tintColor
        ? pick(themes.light.colors)
        : pick(themes.dark.colors)
    );
    expect([pick(themes.light.colors), pick(themes.dark.colors)]).toContain(
      mustGlyphProps(root).tintColor
    );
  });

  it('defaults to the secondary tone', async () => {
    const { root } = await renderIcon(<Icon name="check" />);
    expect([themes.light.colors.textSecondary, themes.dark.colors.textSecondary]).toContain(
      mustGlyphProps(root).tintColor
    );
  });

  it('lets an explicit color override the tone', async () => {
    const { root } = await renderIcon(<Icon name="check" tone="accent" color="#123456" />);
    expect(mustGlyphProps(root).tintColor).toBe('#123456');
  });
});

describe('Icon accessibility', () => {
  it('is decorative by default: hidden from AT, no role, no label', async () => {
    const { root } = await renderIcon(<Icon name="check" />);
    const props = wrapperProps(root);
    expect(props.accessibilityElementsHidden).toBe(true);
    expect(props.importantForAccessibility).toBe('no-hide-descendants');
    expect(props.accessibilityLabel).toBeUndefined();
    expect(props.accessibilityRole).toBeUndefined();
    // Native hiding only — the web `aria-hidden` spread below is web-only.
    expect(props['aria-hidden']).toBeUndefined();
  });

  it('is a labelled image only when accessibilityLabel is given', async () => {
    const { root } = await renderIcon(<Icon name="close" accessibilityLabel="Close" />);
    const props = wrapperProps(root);
    expect(props.accessibilityElementsHidden).toBe(false);
    expect(props.importantForAccessibility).toBe('yes');
    expect(props.accessibilityLabel).toBe('Close');
    expect(props.accessibilityRole).toBe('image');
    // The semantics live on the wrapper; the SymbolView inside forwards none
    // of them on web/Android and must not be the (dropping) carrier.
    const glyph = mustGlyphProps(root);
    expect(glyph.accessibilityLabel).toBeUndefined();
    expect(glyph.accessibilityRole).toBeUndefined();
  });

  it('hides a decorative glyph from web AT with aria-hidden (SymbolView drops the native props there)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const { root } = await renderIcon(<Icon name="check" />);
      expect(wrapperProps(root)['aria-hidden']).toBe(true);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('never aria-hides a labelled icon on web, so its name survives', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const { root } = await renderIcon(<Icon name="close" accessibilityLabel="Close" />);
      const props = wrapperProps(root);
      expect(props['aria-hidden']).toBeUndefined();
      expect(props.accessibilityLabel).toBe('Close');
      expect(props.accessibilityRole).toBe('image');
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('Icon catalogue', () => {
  it.each(KEPT_NAMES)('renders a glyph for %s', async (name) => {
    const { root } = await renderIcon(<Icon name={name} />);
    const props = mustGlyphProps(root);
    expect(props.tintColor).toBeDefined();
    expect(props.name).toBeDefined();
    // The glyph never shrinks away inside a row — the no-shrink now sits on
    // the wrapper that also carries the accessibility semantics.
    const flat = (StyleSheet.flatten(wrapperProps(root).style as never) ?? {}) as Record<
      string,
      unknown
    >;
    expect(flat.flexShrink).toBe(0);
    expect(props).toBeDefined();
  });
});

describe('RowChevron', () => {
  it('renders a static SVG stroke and no SymbolView (no per-row Android font load)', async () => {
    const { root } = await renderIcon(<RowChevron size={16} tone="tertiary" />);
    // No tintColor host anywhere: nothing in this tree async-loads a font.
    expect(glyphProps(root)).toBeNull();
    expect(hostsOfType(root, 'RNSVGSvgView')).toHaveLength(1);
    const paths = hostsOfType(root, 'RNSVGPath');
    expect(paths).toHaveLength(1);
    // The stroke carries the resolved tertiary colour (react-native-svg folds
    // it to an ARGB brush payload: 0xFFRRGGBB, signed or unsigned).
    const stroke = JSON.stringify(paths[0]?.stroke);
    const argbOf = (hex: string) => {
      const rgb = Number.parseInt(hex.slice(1), 16);
      const argb = (0xff000000 | rgb) >>> 0;
      return [argb, argb | 0].map(String);
    };
    const candidates = [themes.light.colors.textTertiary, themes.dark.colors.textTertiary].flatMap(
      argbOf
    );
    expect(candidates.some((candidate) => stroke.includes(candidate))).toBe(true);
    expect(String(paths[0]?.d)).toContain('16.5');
  });

  it('is decorative: hidden from AT on the wrapper, labelled never', async () => {
    const { root } = await renderIcon(<RowChevron />);
    const props = wrapperProps(root);
    expect(props.accessibilityElementsHidden).toBe(true);
    expect(props.importantForAccessibility).toBe('no-hide-descendants');
    expect(props.accessibilityLabel).toBeUndefined();
    expect(props.accessibilityRole).toBeUndefined();
  });

  it('flips under RTL and stays unflipped under LTR', async () => {
    const original = I18nManager.isRTL;
    try {
      I18nManager.isRTL = false;
      const ltr = await renderIcon(<RowChevron />);
      const ltrFlat = (StyleSheet.flatten(wrapperProps(ltr.root).style as never) ?? {}) as Record<
        string,
        unknown
      >;
      expect(ltrFlat.transform).toBeUndefined();
      expect(ltrFlat.flexShrink).toBe(0);

      I18nManager.isRTL = true;
      const rtl = await renderIcon(<RowChevron />);
      const rtlFlat = (StyleSheet.flatten(wrapperProps(rtl.root).style as never) ?? {}) as Record<
        string,
        unknown
      >;
      expect(rtlFlat.transform).toEqual([{ scaleX: -1 }]);
    } finally {
      I18nManager.isRTL = original;
    }
  });
});
