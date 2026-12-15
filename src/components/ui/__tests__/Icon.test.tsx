/**
 * Icon contracts: tone resolves through theme tokens (explicit `color`
 * wins); decorative by default, labelled only with `accessibilityLabel`,
 * both on the owned wrapper `View`; every catalogue name renders its
 * exact `{ios, android}` spec. `RowChevron`/`RowCheck`/`RowClose`/
 * `RowExternal` and `copy` are static SVG with no `SymbolView`.
 */

import { render } from '@testing-library/react-native';
import React from 'react';
import { Appearance, I18nManager, Platform, StyleSheet } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Icon, RowCheck, RowChevron, RowClose, RowExternal, type IconName } from '../Icon';

/**
 * `expo-symbols` as a props capture: forwards only name/size/tintColor,
 * dropping accessibility props like the real web/Android `SymbolView`.
 */
jest.mock('expo-symbols', () => {
  const ReactMock = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');

  function SymbolView(props: { name: unknown; size?: number; tintColor?: string }) {
    // Forward glyph props verbatim — that capture is the mock's whole job.
    return ReactMock.createElement(View, {
      name: props.name,
      size: props.size,
      tintColor: props.tintColor,
    } as never);
  }
  return { SymbolView };
});

function renderIcon(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

/** Pins the OS scheme `ThemeProvider` resolves, so tone assertions can
 * demand the exact colour of that scheme. */
function mockSystemScheme(scheme: 'light' | 'dark'): jest.SpyInstance {
  return jest.spyOn(Appearance, 'getColorScheme').mockReturnValue(scheme);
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

/** Flattened style of the owned wrapper `View`. */
function flatStyleOf(root: unknown): Record<string, unknown> {
  return (StyleSheet.flatten(wrapperProps(root).style as never) ?? {}) as Record<string, unknown>;
}

/** react-native-svg folds colours to an ARGB brush payload (signed/unsigned). */
function brushCarriesColour(payload: unknown, hex: string): boolean {
  const rgb = Number.parseInt(hex.slice(1), 16);
  const argb = (0xff000000 | rgb) >>> 0;
  const text = JSON.stringify(payload);
  return [String(argb), String(argb | 0)].some((candidate) => text.includes(candidate));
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
  const tonePicks = [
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
  ] as const;
  // One render per test: a second ThemeProvider would overlap async hydration.
  const toneCases = (['light', 'dark'] as const).flatMap((scheme) =>
    tonePicks.map(([tone, pick]) => ({ tone, pick, scheme }))
  );

  it.each(toneCases)(
    'tone $tone under the $scheme scheme resolves to its exact theme colour',
    async ({ tone, pick, scheme }) => {
      // Exact equality against the mocked scheme's colour.
      const spy = mockSystemScheme(scheme);
      try {
        const { root } = await renderIcon(<Icon name="lock" tone={tone} />);
        expect(mustGlyphProps(root).tintColor).toBe(pick(themes[scheme].colors));
      } finally {
        spy.mockRestore();
      }
    }
  );

  it('defaults to the secondary tone', async () => {
    const spy = mockSystemScheme('dark');
    try {
      const { root } = await renderIcon(<Icon name="lock" />);
      expect(mustGlyphProps(root).tintColor).toBe(themes.dark.colors.textSecondary);
    } finally {
      spy.mockRestore();
    }
  });

  it('lets an explicit color override the tone', async () => {
    const { root } = await renderIcon(<Icon name="lock" tone="accent" color="#123456" />);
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

/**
 * The expected catalogue, duplicated from `Icon.tsx` on purpose: this map
 * is the pin, so swapping two valid specs must fail here.
 */
const EXPECTED_SPECS: Record<Exclude<IconName, 'copy'>, { ios: string; android: string }> = {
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

/** Every catalogue name except `copy`, which has no SymbolView spec (below). */
const SYMBOL_KEPT_NAMES = KEPT_NAMES.filter((name) => name !== 'copy');

describe('Icon catalogue', () => {
  it('pins exactly the pruned catalogue names, no more, no fewer', () => {
    // `copy` has no SymbolView spec (static fill, pinned below).
    expect(Object.keys(EXPECTED_SPECS).sort()).toEqual([...SYMBOL_KEPT_NAMES].sort());
    expect(SYMBOL_KEPT_NAMES).toEqual(KEPT_NAMES.filter((name) => name !== 'copy'));
  });

  // Unlabelled static-row names dispatch to SVG strokes (pinned below).
  const STATIC_ROW_PATHS: Partial<Record<IconName, string>> = {
    chevron: 'M9 4.5L16.5 12L9 19.5',
    check: 'M4.5 12.5l5 5L19.5 6.5',
    close: 'M6 6l12 12M18 6L6 18',
    external: 'M14 4h6v6M20 4L11 13M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5',
  };

  it.each(SYMBOL_KEPT_NAMES)('renders the exact glyph spec for %s', async (name) => {
    const root = (
      await renderIcon(
        <Icon name={name} accessibilityLabel={STATIC_ROW_PATHS[name] ? name : undefined} />
      )
    ).root;
    const props = mustGlyphProps(root);
    expect(props.tintColor).toBeDefined();
    // Identity, not definedness: a swapped valid glyph must fail here.
    expect(props.name).toEqual(EXPECTED_SPECS[name]);
    expect(flatStyleOf(root).flexShrink).toBe(0);
  });

  it.each(Object.entries(STATIC_ROW_PATHS) as [IconName, string][])(
    'unlabelled %s dispatches to its static stroke path, no SymbolView',
    async (name, expectedD) => {
      const { root } = await renderIcon(<Icon name={name} />);
      expect(glyphProps(root)).toBeNull();
      const paths = hostsOfType(root, 'RNSVGPath');
      expect(paths).toHaveLength(1);
      expect(String(paths[0]?.d)).toBe(expectedD);
      expect(paths[0]?.stroke).toBeDefined();
    }
  );
});

describe('Icon copy (static SVG dispatch)', () => {
  // Duplicated from `Icon.tsx` on purpose: this string is the pin.
  const COPY_PATH =
    'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z';

  it('renders a static filled Path and no SymbolView (no per-row font load)', async () => {
    const spy = mockSystemScheme('dark');
    try {
      const { root } = await renderIcon(<Icon name="copy" size={14} tone="tertiary" />);
      // No tintColor host anywhere: nothing in this tree async-loads a font.
      expect(glyphProps(root)).toBeNull();
      expect(hostsOfType(root, 'RNSVGSvgView')).toHaveLength(1);
      const paths = hostsOfType(root, 'RNSVGPath');
      expect(paths).toHaveLength(1);
      expect(String(paths[0]?.d)).toBe(COPY_PATH);
      expect(brushCarriesColour(paths[0]?.fill, themes.dark.colors.textTertiary)).toBe(true);
      expect(paths[0]?.stroke).toBeUndefined();
      expect(flatStyleOf(root).flexShrink).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('lets an explicit colour override the tone on the fill', async () => {
    const { root } = await renderIcon(<Icon name="copy" tone="accent" color="#123456" />);
    expect(glyphProps(root)).toBeNull();
    const paths = hostsOfType(root, 'RNSVGPath');
    expect(paths).toHaveLength(1);
    expect(brushCarriesColour(paths[0]?.fill, '#123456')).toBe(true);
  });

  it('is decorative by default: hidden from AT on the wrapper, labelled never', async () => {
    const { root } = await renderIcon(<Icon name="copy" />);
    const props = wrapperProps(root);
    expect(props.accessibilityElementsHidden).toBe(true);
    expect(props.importantForAccessibility).toBe('no-hide-descendants');
    expect(props.accessibilityLabel).toBeUndefined();
    expect(props.accessibilityRole).toBeUndefined();
  });

  it('is a labelled image only when accessibilityLabel is given', async () => {
    const { root } = await renderIcon(<Icon name="copy" accessibilityLabel="Copy" />);
    const props = wrapperProps(root);
    expect(props.accessibilityElementsHidden).toBe(false);
    expect(props.importantForAccessibility).toBe('yes');
    expect(props.accessibilityLabel).toBe('Copy');
    expect(props.accessibilityRole).toBe('image');
  });

  it('never flips under RTL (a fill mark, not a trailing-edge affordance)', async () => {
    const original = I18nManager.isRTL;
    try {
      I18nManager.isRTL = true;
      const { root } = await renderIcon(<Icon name="copy" />);
      expect(flatStyleOf(root).transform).toBeUndefined();
    } finally {
      I18nManager.isRTL = original;
    }
  });
});

describe('RowChevron', () => {
  it('renders a static SVG stroke and no SymbolView (no per-row Android font load)', async () => {
    const spy = mockSystemScheme('dark');
    try {
      const { root } = await renderIcon(<RowChevron size={16} tone="tertiary" />);
      // No tintColor host anywhere: nothing in this tree async-loads a font.
      expect(glyphProps(root)).toBeNull();
      expect(hostsOfType(root, 'RNSVGSvgView')).toHaveLength(1);
      const paths = hostsOfType(root, 'RNSVGPath');
      expect(paths).toHaveLength(1);
      expect(brushCarriesColour(paths[0]?.stroke, themes.dark.colors.textTertiary)).toBe(true);
      expect(String(paths[0]?.d)).toContain('16.5');
    } finally {
      spy.mockRestore();
    }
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
      expect(flatStyleOf(ltr.root).transform).toBeUndefined();
      expect(flatStyleOf(ltr.root).flexShrink).toBe(0);

      I18nManager.isRTL = true;
      const rtl = await renderIcon(<RowChevron />);
      expect(flatStyleOf(rtl.root).transform).toEqual([{ scaleX: -1 }]);
    } finally {
      I18nManager.isRTL = original;
    }
  });
});

describe('RowCheck / RowClose / RowExternal (static per-row glyphs)', () => {
  // Factories, not elements (JSX in an array trips the jsx-key lint).
  const cases = [
    [
      'RowCheck',
      () => <RowCheck size={16} tone="accent" color="#123456" />,
      'M4.5 12.5l5 5L19.5 6.5',
    ],
    [
      'RowClose',
      () => <RowClose size={16} tone="accent" color="#123456" />,
      'M6 6l12 12M18 6L6 18',
    ],
    [
      'RowExternal',
      () => <RowExternal size={14} tone="accent" color="#123456" />,
      'M14 4h6v6M20 4L11 13M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5',
    ],
  ] as const;

  it.each(cases)(
    '%s renders a static SVG stroke, no SymbolView, honouring the explicit colour',
    async (_name, makeElement, expectedD) => {
      const { root } = await renderIcon(makeElement());
      expect(glyphProps(root)).toBeNull();
      expect(hostsOfType(root, 'RNSVGSvgView')).toHaveLength(1);
      const paths = hostsOfType(root, 'RNSVGPath');
      expect(paths).toHaveLength(1);
      expect(String(paths[0]?.d)).toBe(expectedD);
      expect(brushCarriesColour(paths[0]?.stroke, '#123456')).toBe(true);
      const props = wrapperProps(root);
      expect(props.accessibilityElementsHidden).toBe(true);
      expect(props.accessibilityLabel).toBeUndefined();
    }
  );

  it('flips only the external arrow under RTL; check and close stay put', async () => {
    const original = I18nManager.isRTL;
    try {
      I18nManager.isRTL = true;
      const flatOf = async (element: React.ReactElement) =>
        flatStyleOf((await renderIcon(element)).root);
      expect((await flatOf(<RowExternal />)).transform).toEqual([{ scaleX: -1 }]);
      expect((await flatOf(<RowCheck />)).transform).toBeUndefined();
      expect((await flatOf(<RowClose />)).transform).toBeUndefined();
    } finally {
      I18nManager.isRTL = original;
    }
  });
});
