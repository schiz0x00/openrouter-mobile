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
 */

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { ScrollViewStyleReset } from 'expo-router/html';

import Root from '../+html';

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

  it('declares media-scoped theme-color and color-scheme for dark mobile chrome', () => {
    const themeColors = metaProps('theme-color');
    expect(themeColors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          media: '(prefers-color-scheme: light)',
          content: '#FCFCFE',
        }),
        expect.objectContaining({
          media: '(prefers-color-scheme: dark)',
          content: '#03080A',
        }),
      ])
    );
    expect(metaProps('color-scheme')).toEqual([expect.objectContaining({ content: 'light dark' })]);
  });

  it('paints a scheme-matched document background before hydration', () => {
    const styles = headElements()
      .filter((el) => el.type === 'style')
      .map((el) => String(propsOf(el).children ?? ''));
    const css = styles.join('\n');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain('background:#03080A');
    expect(css).toContain('@media (prefers-color-scheme: light)');
    expect(css).toContain('background:#FCFCFE');
  });
});
