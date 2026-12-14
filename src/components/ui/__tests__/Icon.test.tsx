/**
 * Icon contracts:
 *   - `tone` resolves through the theme colour tokens; an explicit `color`
 *     overrides the tone.
 *   - Decorative by default (hidden from AT, no role/label); labelled only
 *     when `accessibilityLabel` is given (role `image`). Both live on the
 *     owned wrapper `View`, because expo-symbols' web/Android `SymbolView`
 *     forwards no accessibility props at all — the glyph node must not be
 *     carrying (and dropping) them.
 *   - Every name in the pruned catalogue renders its exact
 *     `{ios, android}` glyph spec (the expected map below deliberately
 *     duplicates `Icon.tsx`'s — swapping two valid specs, e.g.
 *     `eye` <-> `eye-off`, must fail here, not render a plausible wrong
 *     glyph). Tone assertions pin the exact colour of the mocked system
 *     scheme, never "either theme", so a wrong-theme-source regression
 *     (hardcoded light, say) fails the dark case.
 *   - `RowChevron` is a static SVG stroke with no `SymbolView` anywhere in
 *     its tree (no per-row Android font load), decorative, RTL-flipped.
 *     `RowCheck`/`RowClose`/`RowExternal` are the same static family; only
 *     the external arrow flips under RTL.
 *   - `copy` dispatches inside `Icon` to a static filled SVG path (the
 *     Material `content_copy` mark is a fill, not a stroke) — no
 *     `SymbolView`, exact path and resolved fill, same wrapper semantics,
 *     never RTL-flipped.
 */

import { render } from '@testing-library/react-native';
import React from 'react';
import { Appearance, I18nManager, Platform, StyleSheet } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Icon, RowCheck, RowChevron, RowClose, RowExternal, type IconName } from '../Icon';

/**
 * `expo-symbols` as a props capture (the platform-android tabsLayout
 * pattern): the contract under test is the spec `Icon` hands the host.
 * The real iOS host resolves the `{ios, android}` object to its `ios`
 * string before the test tree sees it, so an android-only swap was
 * invisible here. The capture forwards only name/size/tintColor — like
 * the real web/Android `SymbolView` it drops accessibility props, which
 * is why those live on `Icon`'s owned wrapper.
 */
jest.mock('expo-symbols', () => {
  const ReactMock = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');

  function SymbolView(props: { name: unknown; size?: number; tintColor?: string }) {
    // `name`/`tintColor` are glyph props, not `ViewProps` — forwarding them
    // verbatim is the capture's whole job, hence the cast.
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

/**
 * Pins the OS scheme `ThemeProvider` resolves (the stored preference is
 * `system` in this harness — nothing here calls `setPreference`), so a
 * tone assertion can demand the exact colour of *that* scheme. This is
 * the `ThemeProvider.hydration.test` Appearance-mock pattern.
 */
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
  // One render per test (a second ThemeProvider mounted inside one test
  // overlaps the first's pending async hydration): every tone × scheme.
  const toneCases = (['light', 'dark'] as const).flatMap((scheme) =>
    tonePicks.map(([tone, pick]) => ({ tone, pick, scheme }))
  );

  it.each(toneCases)(
    'tone $tone under the $scheme scheme resolves to its exact theme colour',
    async ({ tone, pick, scheme }) => {
      // Exact equality against the mocked scheme's colour: an either-theme
      // assertion (the old ternary) could not catch `Icon` resolving tones
      // from the wrong theme source, because whichever theme it happened
      // to use was accepted by construction.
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
 * The expected catalogue, duplicated from `Icon.tsx`'s `ICONS` on purpose:
 * this map *is* the pin. If two valid specs are swapped in production
 * (`eye` <-> `eye-off`, or `key`'s horizontal SF glyph onto `keys`), the
 * production render no longer equals this map and the test fails — a
 * definedness assertion (the old form) stayed green through any such swap
 * because both glyphs exist. Types catch nonexistent names; only this
 * duplication catches wrong-but-valid assignments, on both platforms
 * (the `expo-symbols` capture above forwards the whole spec object).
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
    // `copy` is the one name with no SymbolView spec: it dispatches to a
    // static SVG fill path (pinned in the copy suite below), so the spec
    // map covers every other catalogue name exactly — no more, no fewer.
    expect(Object.keys(EXPECTED_SPECS).sort()).toEqual([...SYMBOL_KEPT_NAMES].sort());
    expect(SYMBOL_KEPT_NAMES).toEqual(KEPT_NAMES.filter((name) => name !== 'copy'));
  });

  // Unlabelled chevron/check/close/external dispatch to static SVG strokes
  // (pinned in the static-dispatch suite below); the SymbolView spec is
  // still the labelled rendering, so those four render labelled here.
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
    // Identity, not definedness: the full {ios, android} spec must equal
    // the pinned map entry, so a swap with any other valid glyph fails.
    expect(props.name).toEqual(EXPECTED_SPECS[name]);
    // The glyph never shrinks away inside a row — the no-shrink now sits on
    // the wrapper that also carries the accessibility semantics.
    const flat = (StyleSheet.flatten(wrapperProps(root).style as never) ?? {}) as Record<
      string,
      unknown
    >;
    expect(flat.flexShrink).toBe(0);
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
  // The Material `content_copy` mark, duplicated from `Icon.tsx` on purpose:
  // this string *is* the pin, so a drifted or transposed path fails here.
  const COPY_PATH =
    'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z';

  function fillCarriesColour(pathProps: Record<string, unknown>, hex: string): boolean {
    // react-native-svg folds the fill to an ARGB brush payload (0xFFRRGGBB,
    // signed or unsigned), like the stroke assertions in the RowChevron suite.
    const fill = JSON.stringify(pathProps.fill);
    const rgb = Number.parseInt(hex.slice(1), 16);
    const argb = (0xff000000 | rgb) >>> 0;
    return [String(argb), String(argb | 0)].some((candidate) => fill.includes(candidate));
  }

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
      // The fill carries the resolved dark tertiary exactly, and the mark is
      // filled, never stroked.
      expect(fillCarriesColour(paths[0] ?? {}, themes.dark.colors.textTertiary)).toBe(true);
      expect(paths[0]?.stroke).toBeUndefined();
      // The glyph never shrinks away inside a row — the no-shrink sits on
      // the same owned wrapper as every other Icon.
      const flat = (StyleSheet.flatten(wrapperProps(root).style as never) ?? {}) as Record<
        string,
        unknown
      >;
      expect(flat.flexShrink).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('lets an explicit colour override the tone on the fill', async () => {
    const { root } = await renderIcon(<Icon name="copy" tone="accent" color="#123456" />);
    expect(glyphProps(root)).toBeNull();
    const paths = hostsOfType(root, 'RNSVGPath');
    expect(paths).toHaveLength(1);
    expect(fillCarriesColour(paths[0] ?? {}, '#123456')).toBe(true);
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
      const flat = (StyleSheet.flatten(wrapperProps(root).style as never) ?? {}) as Record<
        string,
        unknown
      >;
      expect(flat.transform).toBeUndefined();
    } finally {
      I18nManager.isRTL = original;
    }
  });
});

describe('RowChevron', () => {
  it('renders a static SVG stroke and no SymbolView (no per-row Android font load)', async () => {
    // Dark scheme pinned (see the tone suite): the stroke must carry the
    // dark tertiary exactly, not merely whichever theme it resolved.
    const spy = mockSystemScheme('dark');
    try {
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
      const candidates = argbOf(themes.dark.colors.textTertiary);
      expect(candidates.some((candidate) => stroke.includes(candidate))).toBe(true);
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

describe('RowCheck / RowClose / RowExternal (static per-row glyphs)', () => {
  // Factories, not elements: JSX stored in an array literal trips the
  // jsx-key lint, and each case renders a fresh element anyway.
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
      // The explicit colour wins over the tone, folded to an ARGB brush.
      const stroke = JSON.stringify(paths[0]?.stroke);
      const rgb = Number.parseInt('123456', 16);
      const argb = (0xff000000 | rgb) >>> 0;
      expect([String(argb), String(argb | 0)].some((c) => stroke.includes(c))).toBe(true);
      const props = wrapperProps(root);
      expect(props.accessibilityElementsHidden).toBe(true);
      expect(props.accessibilityLabel).toBeUndefined();
    }
  );

  it('flips only the external arrow under RTL; check and close stay put', async () => {
    const original = I18nManager.isRTL;
    try {
      I18nManager.isRTL = true;
      const flatOf = async (element: React.ReactElement) => {
        const { root } = await renderIcon(element);
        return (StyleSheet.flatten(wrapperProps(root).style as never) ?? {}) as Record<
          string,
          unknown
        >;
      };
      expect((await flatOf(<RowExternal />)).transform).toEqual([{ scaleX: -1 }]);
      expect((await flatOf(<RowCheck />)).transform).toBeUndefined();
      expect((await flatOf(<RowClose />)).transform).toBeUndefined();
    } finally {
      I18nManager.isRTL = original;
    }
  });
});
