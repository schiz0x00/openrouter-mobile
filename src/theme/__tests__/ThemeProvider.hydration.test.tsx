/**
 * @jest-environment jsdom
 */

/**
 * Hydration of the theme.
 *
 * The static web build renders in Node, where there is no `matchMedia`, so the
 * exported HTML is always the light palette. `useColorScheme()` reads
 * `Appearance.getColorScheme()` *during render* (that is react-native-web's
 * implementation), so in a dark-preference browser the first client render
 * would be dark — React finds different text and colours than the HTML it is
 * hydrating and throws the whole tree away. This test renders the provider
 * with `react-dom/server`, hydrates it with a dark Appearance, and asserts
 * that the hydration render agrees with the server and that the live scheme
 * applies immediately afterwards.
 *
 * It deliberately does not use RNTL: React Native Testing Library renders
 * client-side only, so it cannot observe a hydration pass at all.
 */

import React, { act } from 'react';
import { Appearance } from 'react-native';

import { ThemeProvider, useTheme } from '../ThemeProvider';

// jsdom does not implement the web globals React's DOM server build reads at
// module scope. Node's are drop-ins, and they have to exist before that module
// loads.
const nodeGlobals = globalThis as {
  MessageChannel?: unknown;
  TextDecoder?: unknown;
  TextEncoder?: unknown;
};
nodeGlobals.MessageChannel ??= require('node:worker_threads').MessageChannel;
nodeGlobals.TextEncoder ??= require('node:util').TextEncoder;
nodeGlobals.TextDecoder ??= require('node:util').TextDecoder;

function Scheme() {
  const theme = useTheme();
  return React.createElement('span', { 'data-scheme': theme.name }, theme.name);
}

describe('the theme hydrates against the palette the server rendered', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses the server snapshot for the hydration render, then the live scheme', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    // Loaded after the polyfill above; the browser server build reads it at
    // module scope.
    const { renderToString } = require('react-dom/server') as typeof import('react-dom/server');
    const { hydrateRoot } = require('react-dom/client') as typeof import('react-dom/client');

    // What static rendering produces: no matchMedia, therefore light.
    const html = renderToString(
      <ThemeProvider>
        <Scheme />
      </ThemeProvider>
    );
    expect(html).toContain('>light</span>');

    // The browser this HTML is opened in prefers dark.
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('dark');

    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);

    const recoverable: string[] = [];
    let root: ReturnType<typeof hydrateRoot> | null = null;
    await act(async () => {
      root = hydrateRoot(
        container,
        <ThemeProvider>
          <Scheme />
        </ThemeProvider>,
        { onRecoverableError: (error) => recoverable.push(String(error)) }
      );
    });

    // A mismatch here is React discarding the server tree — the failure this
    // test exists to prevent.
    expect(recoverable.join('\n')).not.toMatch(/hydrat|did not match|418/i);

    // And the preference the visitor actually has is applied afterwards,
    // without regenerating the document.
    await act(async () => {});
    expect(container.textContent).toBe('dark');

    await act(async () => {
      root?.unmount();
    });
    container.remove();
  });
});
