/**
 * @jest-environment jsdom
 */

/**
 * Hydration: the static HTML is always light (Node has no matchMedia), so
 * the first client render must agree with it, then apply the live scheme.
 * Uses react-dom/server + hydrateRoot (RNTL cannot observe hydration).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { act } from 'react';
import { Appearance, Platform } from 'react-native';

import { resetStoredThemePreferenceForTests, ThemeProvider, useTheme } from '../ThemeProvider';
import { themes } from '../tokens';

// Fake MessageChannel backed by queueMicrotask: real worker ports keep
// Jest's event loop alive. Installed before react-dom loads (scheduler).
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
    // Forced-dark preference lands after hydration: metas/background must
    // be rewritten to the resolved theme, media dropped.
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
      // Relational to `themes.dark.colors.background`, not a literal hex:
      // a stale-seed sync bug must fail; a token change must not.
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
