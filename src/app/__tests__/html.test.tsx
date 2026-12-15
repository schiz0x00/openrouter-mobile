/**
 * Pins load-bearing `+html.tsx` head metas (viewport-fit, CSP, referrer,
 * theme-color) by invoking `Root` and walking its element tree. Renders
 * nothing: no DOM, no scheduler.
 */

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { ScrollViewStyleReset } from 'expo-router/html';

import Root from '../+html';
import { themes } from '../../theme/tokens';

/**
 * The title is emitted by `_layout.tsx` via helmet, which this suite cannot
 * render — so that one assertion reads the layout source instead.
 */
declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as { readFileSync: (path: string, encoding: string) => string };
const nodePath = require('path') as { join: (...parts: string[]) => string };

function propsOf(el: ReactElement): Record<string, unknown> {
  return el.props as Record<string, unknown>;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (isValidElement(node)) {
    out.push(node);
    collectElements(propsOf(node).children as ReactNode, out);
  }
  return out;
}

function headElements(): ReactElement[] {
  const tree = Root({ children: null });
  return collectElements(tree);
}

function metaProps(name: string): Record<string, unknown>[] {
  return headElements()
    .filter((el) => el.type === 'meta' && propsOf(el).name === name)
    .map((el) => propsOf(el));
}

describe('+html static document', () => {
  it('pins viewport-fit=cover so web safe-area insets are real', () => {
    const viewports = metaProps('viewport');
    expect(viewports).toHaveLength(1);
    expect(String(viewports[0]?.content)).toContain('viewport-fit=cover');
  });

  it('keeps ScrollViewStyleReset in the head so web ScrollViews scroll', () => {
    const types = headElements().map((el) => el.type);
    expect(types).toContain(ScrollViewStyleReset);
  });

  // Relational, never literal: metas must equal the theme tokens, so a
  // token change without updating `+html.tsx` turns this suite red.
  it('declares media-scoped theme-color and color-scheme for dark mobile chrome', () => {
    const themeColors = metaProps('theme-color');
    expect(themeColors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          media: '(prefers-color-scheme: light)',
          content: themes.light.colors.background,
        }),
        expect.objectContaining({
          media: '(prefers-color-scheme: dark)',
          content: themes.dark.colors.background,
        }),
      ])
    );
    expect(metaProps('color-scheme')).toEqual([expect.objectContaining({ content: 'light dark' })]);
  });

  it('gives every web page a non-empty document title via the root layout Head', () => {
    const layout = fs.readFileSync(nodePath.join(__dirname, '../_layout.tsx'), 'utf8');
    expect(layout).toContain("from 'expo-router/head'");
    // No `Head.Title` in SDK 57: the helmet child is the raw `<title>`.
    expect(layout).toMatch(/<title>\{documentTitleForPathname\(pathname\)\}<\/title>/);
    expect(layout).toContain("if (pathname === null) return 'OpenRouter Mobile';");
    expect(layout).toContain("return 'OpenRouter Mobile';");
  });

  it('ships a CSP meta boxing loads to self plus the OpenRouter origin', () => {
    const csps = headElements().filter(
      (el) => el.type === 'meta' && propsOf(el).httpEquiv === 'Content-Security-Policy'
    );
    expect(csps).toHaveLength(1);
    const content = String(propsOf(csps[0]!).content);
    expect(content).toContain("default-src 'self'");
    expect(content).toContain("script-src 'self'");
    expect(content).toContain("style-src 'self' 'unsafe-inline'");
    // Logos are served from openrouter.ai, not 'self' — do not drop it.
    expect(content).toContain("img-src 'self' https://openrouter.ai data: blob:");
    expect(content).toContain("connect-src 'self' https://openrouter.ai");
    expect(content).toContain("object-src 'none'");
    expect(content).not.toContain('*');
    expect(content).not.toMatch(/script-src[^;]*unsafe-eval/);
    // A CSP meta governs only resources after it, so it must precede the
    // style reset (and any preloaded asset) in the head.
    const elements = headElements();
    const cspIndex = elements.indexOf(csps[0]!);
    const resetIndex = elements.findIndex((el) => el.type === ScrollViewStyleReset);
    expect(resetIndex).toBeGreaterThan(cspIndex);
  });

  it('ships a no-referrer Referrer-Policy meta so identifier URLs never leak', () => {
    // /key/<sha256…> and /generation/<id> URLs must not ride out as the
    // Referer of an external open or a subresource fetch.
    expect(metaProps('referrer')).toEqual([expect.objectContaining({ content: 'no-referrer' })]);
  });

  it('paints a scheme-matched document background before hydration', () => {
    const styles = headElements()
      .filter((el) => el.type === 'style')
      .map((el) => String(propsOf(el).children ?? ''));
    const css = styles.join('\n');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain(`background:${themes.dark.colors.background}`);
    expect(css).toContain('@media (prefers-color-scheme: light)');
    expect(css).toContain(`background:${themes.light.colors.background}`);
  });
});
