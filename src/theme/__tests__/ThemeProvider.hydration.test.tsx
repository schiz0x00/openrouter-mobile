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

import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { act } from 'react';
import { Appearance, Platform } from 'react-native';

import { resetStoredThemePreferenceForTests, ThemeProvider, useTheme } from '../ThemeProvider';
import { themes } from '../tokens';

// jsdom does not implement the web globals React's DOM server build reads at
// module scope. Node's are drop-ins, and they have to exist before that module
// loads.
//
// `MessageChannel` is the exception: it must NOT be Node's worker_threads
// implementation. `react-dom/client` pulls in the scheduler, which builds a
// module-scope `MessageChannel` whose ports are never closed or unref'd —
// real worker ports keep Jest's event loop alive ("did not exit
// gracefully…force exiting"), and a suite that trains everyone to ignore
// `--detectOpenHandles` masks the next real leak. So before any react-dom
// code loads we install a fake backed by `queueMicrotask`: it satisfies the
// scheduler's uses (`port1.onmessage = …`, `port2.postMessage(…)`) with no
// OS handles at all. The root unmount below then has nothing left behind.
class FakeMessagePort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onmessageerror: ((event: { data: unknown }) => void) | null = null;
  peer: FakeMessagePort | null = null;

  postMessage(data: unknown): void {
    const peer = this.peer;
    if (!peer) return;
    queueMicrotask(() => peer.onmessage?.({ data }));
  }

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    if (type === 'message') this.onmessage = listener;
  }

  removeEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    if (type === 'message' && this.onmessage === listener) this.onmessage = null;
  }

  start(): void {
    // A fake port has no buffered backlog to flush.
  }

  close(): void {
    this.onmessage = null;
    this.peer = null;
  }
}

class FakeMessageChannel {
  port1: FakeMessagePort;
  port2: FakeMessagePort;

  constructor() {
    this.port1 = new FakeMessagePort();
    this.port2 = new FakeMessagePort();
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

const nodeGlobals = globalThis as {
  MessageChannel?: unknown;
  TextDecoder?: unknown;
  TextEncoder?: unknown;
};
nodeGlobals.MessageChannel = FakeMessageChannel;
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

  it('syncs web theme-color metas and the document background to a forced preference', async () => {
    // `+html.tsx`'s metas/background are keyed to the OS scheme for the
    // pre-hydration paint. Once the stored preference (here: forced dark on
    // a light-OS browser) lands, the provider must rewrite both metas to
    // the resolved background with their `media` dropped — otherwise the
    // chrome asserts the opposite theme for the whole session.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('light');
    await AsyncStorage.setItem('or.theme.v1', 'dark');

    const metas: HTMLMetaElement[] = [];
    for (const [media, content] of [
      ['(prefers-color-scheme: light)', '#FCFCFE'],
      ['(prefers-color-scheme: dark)', '#03080A'],
    ] as const) {
      const meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      meta.setAttribute('media', media);
      meta.setAttribute('content', content);
      document.head.appendChild(meta);
      metas.push(meta);
    }
    const colorSchemeMeta = document.createElement('meta');
    colorSchemeMeta.setAttribute('name', 'color-scheme');
    colorSchemeMeta.setAttribute('content', 'light dark');
    document.head.appendChild(colorSchemeMeta);

    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: ReturnType<typeof createRoot> | null = null;
    try {
      await act(async () => {
        root = createRoot(container);
        root.render(
          <ThemeProvider>
            <Scheme />
          </ThemeProvider>
        );
      });
      // The stored-preference read and the chrome effect it triggers are
      // async; give them their ticks.
      for (let i = 0; i < 5 && container.textContent !== 'dark'; i++) {
        await act(async () => {});
      }
      expect(container.textContent).toBe('dark');
      // Relational, not the literal hex: pinning the expectation to
      // `themes.dark.colors.background` means a dark-token change that the
      // provider faithfully syncs still passes, while a provider that
      // stops syncing (leaving a stale seed behind) fails — a literal
      // expectation would stay green through a token change that left
      // the two sides disagreeing. The seed literals above stay as the
      // simulated pre-hydration `+html.tsx` HTML. The document
      // background expectation is the same token parsed to the
      // `rgb()` form jsdom normalises a hex assignment to.
      const darkBackground = themes.dark.colors.background;
      const darkMatch = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(darkBackground);
      const darkBackgroundRgb = darkMatch
        ? `rgb(${Number.parseInt(darkMatch[1] ?? '0', 16)}, ${Number.parseInt(darkMatch[2] ?? '0', 16)}, ${Number.parseInt(darkMatch[3] ?? '0', 16)})`
        : darkBackground;
      for (const meta of metas) {
        expect(meta.getAttribute('media')).toBeNull();
        expect(meta.getAttribute('content')).toBe(themes.dark.colors.background);
      }
      expect(document.documentElement.style.backgroundColor).toBe(darkBackgroundRgb);
      expect(document.body.style.backgroundColor).toBe(darkBackgroundRgb);
      expect(colorSchemeMeta.getAttribute('content')).toBe('dark');
      expect(document.documentElement.style.colorScheme).toBe('dark');
    } finally {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
      for (const meta of metas) meta.remove();
      colorSchemeMeta.remove();
      document.documentElement.style.backgroundColor = '';
      document.documentElement.style.colorScheme = '';
      document.body.style.backgroundColor = '';
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
      await AsyncStorage.removeItem('or.theme.v1');
      resetStoredThemePreferenceForTests();
    }
  });
});
