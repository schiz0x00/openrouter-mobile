/**
 * The static web document's load-bearing head contract.
 *
 * `src/app/+html.tsx` exists for one reason: `viewport-fit=cover`. Without
 * it a phone browser reports every `env(safe-area-inset-*)` as zero, so
 * `react-native-safe-area-context` hands the web build zero insets and the
 * tab bar / `Screen` padding collapse under the notch on the installed
 * home-screen path — while typecheck, lint and every other test stay green.
 * This suite pins that meta (and the dark-chrome contract beside it:
 * media-scoped `theme-color`s, `color-scheme`, and a pre-hydration
 * background, so mobile browser chrome does not stay white in dark mode)
 * by invoking `Root` and walking the element tree it returns. It renders
 * nothing: no DOM, no scheduler, nothing left running after the suite.
 *
 * Also pinned here: the Content-Security-Policy meta and the `no-referrer`
 * Referrer-Policy meta. The web page's heap holds the API key in memory,
 * so an absent CSP left it at the `default-src *` equivalent; and key /
 * generation identifier URLs must not leak as `Referer` on external
 * opens. The policy's `img-src`/`connect-src` naming
 * `https://openrouter.ai` is load-bearing (lab logos and the API when the
 * web build is hosted off that origin) and must not be "tidied" to
 * `'self'` alone.
 */

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { ScrollViewStyleReset } from 'expo-router/html';

import Root from '../+html';
import { themes } from '../../theme/tokens';

/**
 * The document-title contract is asserted against the root layout's source,
 * not this tree: the title is emitted through expo-router's helmet slot in
 * `RootLayout` (`src/app/_layout.tsx`), which this suite cannot render (it
 * needs the full router/provider harness). A static `<title>` here would
 * ride behind helmet's empty title — the slot is emitted first in the
 * exported head — so the pin lives where the working mechanism is. Same
 * source-read pattern (and narrow `fs`/`path` declarations) as
 * `lib/__tests__/legal.test.ts`.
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

  // Relational, never literal: the pre-hydration paint only matches the
  // app if these metas/CSS equal the themes' backgrounds, so a token
  // change without updating `+html.tsx` must turn this suite red — pinning
  // the hexes on both sides independently stayed green through exactly
  // that drift.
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
    // SDK 57's `expo-router/head` has no `Head.Title` subcomponent (neither
    // typed nor at runtime — the native builds are null shims): the helmet
    // child is the raw `<title>` element. The title is per-route via
    // `documentTitleForPathname`, whose null/unknown-pathname fallbacks are
    // the app name — that fallback is the non-empty guarantee for any page
    // the helper does not name.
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
    // Lab/provider logos are served from openrouter.ai (hosted icons and
    // its image-proxy), which is not 'self' off-origin — dropping it here
    // breaks every logo on a differently-hosted web build.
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
