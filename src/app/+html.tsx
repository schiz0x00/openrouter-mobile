/**
 * The static web document.
 *
 * Expo's default `<head>` is kept as-is, with one change: `viewport-fit=cover`
 * on the viewport meta. Without it a phone browser keeps the page out of the
 * notch and home-indicator areas and reports every `env(safe-area-inset-*)`
 * as zero — so `react-native-safe-area-context`, which reads those variables
 * on web, hands every screen zero insets and the web tab bar sits in the
 * status-bar area when the page is installed to a home screen. With it the
 * page spans the whole viewport and the insets become real, and `Screen`
 * (`components/ui/Screen.tsx`) clears them the same way it does on native.
 *
 * `ScrollViewStyleReset` is Expo's own reset: it is what makes a `ScrollView`
 * scroll on web instead of the document, which is why `body` is
 * `overflow: hidden` below.
 *
 * The document also carries a Content-Security-Policy meta and a
 * `no-referrer` Referrer-Policy meta. This page's JS heap holds the user's
 * API key in memory on web (see the Security section's web disclosure in
 * Settings), with same-origin scripts trusted to read it — so the policy
 * boxes script/style/image/connect loads to `self` plus the one API/logo
 * origin instead of the `default-src *` equivalent an absent policy
 * leaves behind. `img-src` must name `https://openrouter.ai` explicitly:
 * the lab/provider logos (`VendorLogo`) are served from that origin
 * (hosted icons and its image-proxy), which is not `self` when the web
 * build is hosted elsewhere, and `data:`/`blob:` cover the placeholder
 * and blob images the web build produces. `style-src` needs
 * `'unsafe-inline'` for `ScrollViewStyleReset`'s `<style>` element and
 * React Native Web's routinely inlined styles. `no-referrer` stops pages
 * like `/key/<sha256…>` and `/generation/<id>` sending their full URL —
 * stable key/generation identifiers the app keeps out of document titles
 * for the same reason — as `Referer` on external opens and subresource
 * fetches. The meta pair is the in-repo fallback: a meta-delivered policy
 * cannot enforce `frame-ancestors`, so the hosting layer should also send
 * real response headers (CSP with `frame-ancestors 'none'`,
 * `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`) wherever it is
 * configurable — until then this meta is the only place the policy lives.
 */

import { ScrollViewStyleReset } from 'expo-router/html';
import type { PropsWithChildren } from 'react';

/**
 * The meta-delivered CSP (see the file header). Directive choices are
 * pinned by `__tests__/html.test.tsx`; `img-src`/`connect-src` naming
 * `https://openrouter.ai` is load-bearing for the lab logos and the API.
 */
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
        {/* CSP + referrer metas first: a CSP meta only governs resources
            the parser reaches after it, so neither may trail the preloading
            hints/scripts Expo emits below them. */}
        <meta httpEquiv="Content-Security-Policy" content={CONTENT_SECURITY_POLICY} />
        <meta name="referrer" content="no-referrer" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, shrink-to-fit=no, viewport-fit=cover"
        />
        {/* Pre-hydration chrome, keyed to the OS scheme: ThemeProvider drops
            these metas' `media` and rewrites them (plus the document
            background) to the resolved theme once the stored in-app
            preference lands, so a forced Always Light/Dark is not stuck
            behind opposite-scheme browser chrome for the whole session.
            The `color-scheme` meta below is likewise only the
            pre-hydration value (`light dark`): ThemeProvider rewrites it
            to the resolved scheme name (and sets
            `document.documentElement.style.colorScheme`) in the same
            effect, so scrollbars/form widgets follow the in-app theme
            rather than staying keyed to the OS scheme. */}
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#FCFCFE" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#03080A" />
        <meta name="color-scheme" content="light dark" />
        <ScrollViewStyleReset />
        {/* The tab-bar scrollbar rules ride here too: this static document
            is the only stylesheet that exists pre-hydration and in the
            no-JS export, so the classic scrollbar inside the floating web
            tab bar (Windows Chrome/Firefox) is hidden from the first paint
            rather than only once `_layout.web.tsx`'s effect injects its
            copy of the same rules after mount. */}
        <style>{`@media (prefers-color-scheme: dark){html,body{background:#03080A}}@media (prefers-color-scheme: light){html,body{background:#FCFCFE}}[role="navigation"][aria-label="Main"]{scrollbar-width:none}[role="navigation"][aria-label="Main"]::-webkit-scrollbar{display:none}`}</style>
      </head>
      <body>{children}</body>
    </html>
  );
}
