/**
 * Icon contracts:
 *   - `tone` resolves through the theme colour tokens; an explicit `color`
 *     overrides the tone.
 *   - Decorative by default (hidden from AT, no role/label); labelled only
 *     when `accessibilityLabel` is given (role `image`).
 *   - Every name in the pruned catalogue renders a glyph spec.
 */

import { render } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Icon, type IconName } from '../Icon';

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
function glyphProps(root: unknown): Record<string, unknown> {
  let found: Record<string, unknown> | null = null;
  walk(root, (node) => {
    if (!found && node.props && 'tintColor' in node.props) found = node.props;
  });
  expect(found).not.toBeNull();
  return found ?? {};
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
    expect(glyphProps(root).tintColor).toBe(
      pick(themes.light.colors) === glyphProps(root).tintColor
        ? pick(themes.light.colors)
        : pick(themes.dark.colors)
    );
    expect([pick(themes.light.colors), pick(themes.dark.colors)]).toContain(
      glyphProps(root).tintColor
    );
  });

  it('defaults to the secondary tone', async () => {
    const { root } = await renderIcon(<Icon name="check" />);
    expect([themes.light.colors.textSecondary, themes.dark.colors.textSecondary]).toContain(
      glyphProps(root).tintColor
    );
  });

  it('lets an explicit color override the tone', async () => {
    const { root } = await renderIcon(<Icon name="check" tone="accent" color="#123456" />);
    expect(glyphProps(root).tintColor).toBe('#123456');
  });
});

describe('Icon accessibility', () => {
  it('is decorative by default: hidden from AT, no role, no label', async () => {
    const { root } = await renderIcon(<Icon name="check" />);
    const props = glyphProps(root);
    expect(props.accessibilityElementsHidden).toBe(true);
    expect(props.importantForAccessibility).toBe('no-hide-descendants');
    expect(props.accessibilityLabel).toBeUndefined();
    expect(props.accessibilityRole).toBeUndefined();
  });

  it('is a labelled image only when accessibilityLabel is given', async () => {
    const { root } = await renderIcon(<Icon name="close" accessibilityLabel="Close" />);
    const props = glyphProps(root);
    expect(props.accessibilityElementsHidden).toBe(false);
    expect(props.importantForAccessibility).toBe('yes');
    expect(props.accessibilityLabel).toBe('Close');
    expect(props.accessibilityRole).toBe('image');
  });
});

describe('Icon catalogue', () => {
  it.each(KEPT_NAMES)('renders a glyph for %s', async (name) => {
    const { root } = await renderIcon(<Icon name={name} />);
    const props = glyphProps(root);
    expect(props.tintColor).toBeDefined();
    expect(props.name).toBeDefined();
    // The glyph never shrinks away inside a row.
    const flat = (StyleSheet.flatten(props.style as never) ?? {}) as Record<string, unknown>;
    expect(flat.flexShrink).toBe(0);
  });
});
