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
 */

import { ScrollViewStyleReset } from 'expo-router/html';
import type { PropsWithChildren } from 'react';

export default function Root({ children }: PropsWithChildren) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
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
        <style>{`@media (prefers-color-scheme: dark){html,body{background:#03080A}}@media (prefers-color-scheme: light){html,body{background:#FCFCFE}}`}</style>
      </head>
      <body>{children}</body>
    </html>
  );
}
