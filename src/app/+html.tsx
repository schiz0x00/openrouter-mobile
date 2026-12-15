/**
 * Static web document. `viewport-fit=cover` is load-bearing: without it the
 * browser reports every `env(safe-area-inset-*)` as zero and web screens get
 * zero insets. The CSP meta boxes loads to `self` plus the OpenRouter origin
 * (the API key lives in the JS heap on web); `img-src` must name it explicitly
 * because lab logos are served from there, not from `self`. `no-referrer`
 * keeps identifier URLs (`/key/<hash>`) out of outbound `Referer` headers.
 * A meta CSP cannot enforce `frame-ancestors`; the host should also send
 * real CSP/`X-Frame-Options` response headers where configurable.
 */

import { ScrollViewStyleReset } from 'expo-router/html';
import type { PropsWithChildren } from 'react';

/** Pinned by `__tests__/html.test.tsx`; see the file header. */
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' https://openrouter.ai data: blob:; " +
  "connect-src 'self' https://openrouter.ai; font-src 'self' data:; " +
  "worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'";

export default function Root({ children }: PropsWithChildren) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        {/* CSP first: a CSP meta only governs resources after it. */}
        <meta httpEquiv="Content-Security-Policy" content={CONTENT_SECURITY_POLICY} />
        <meta name="referrer" content="no-referrer" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, shrink-to-fit=no, viewport-fit=cover"
        />
        {/* Pre-hydration chrome keyed to the OS scheme; ThemeProvider rewrites
            these metas (and the document background) to the resolved theme. */}
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#FCFCFE" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#03080A" />
        <meta name="color-scheme" content="light dark" />
        <ScrollViewStyleReset />
        {/* Tab-bar scrollbar hidden from first paint (this is the only
            stylesheet that exists pre-hydration / in the no-JS export). */}
        <style>{`@media (prefers-color-scheme: dark){html,body{background:#03080A}}@media (prefers-color-scheme: light){html,body{background:#FCFCFE}}[role="navigation"][aria-label="Main"]{scrollbar-width:none}[role="navigation"][aria-label="Main"]::-webkit-scrollbar{display:none}`}</style>
      </head>
      <body>{children}</body>
    </html>
  );
}
