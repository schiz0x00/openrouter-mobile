/**
 * Hide the classic scrollbar inside the floating web tab bar.
 *
 * The bar (`_layout.web.tsx`) is the app's only horizontally scrolling
 * chrome element: a fixed-height (44pt trigger + 2×4 padding) pill with
 * `overflow-x: auto`. Nothing suppressed its scrollbar, so whenever the
 * pills overflow — browser zoom at ~200%+, a narrow split-screen or desktop
 * window — a classic-scrollbar desktop browser (Windows Chrome/Firefox)
 * rendered a ~17px scrollbar *inside* the 52px pill, eating the bottom
 * padding and clipping the underside of the pills mid-gesture. Mobile
 * overlay scrollbars masked this on phones; the affected surface was
 * desktop web at high zoom, i.e. low-vision desktop users.
 *
 * The suppression cannot ride the RNW style alone: `scrollbar-width` is not
 * a react-native-web `ViewStyle` property RNW promises to forward through
 * `StyleSheet.create`, and the `::-webkit-scrollbar` pseudo-element cannot
 * be expressed there at all. So the layout injects one real stylesheet
 * scoped to the bar's navigation landmark (the same selector
 * `webTabBarScroll` reveals the active pill through), covering both the
 * standard property (Firefox) and the WebKit pseudo-element (Chrome).
 * The `scrollbarWidth: 'none'` entry in the bar's RNW style stays as
 * belt-and-braces for any engine that does forward it.
 *
 * The canonical home for these rules is the `+html.tsx` document
 * stylesheet (it would also cover the pre-hydration / no-JS static export);
 * until that lands there, this injection is the production path. It is
 * idempotent (guarded by element id) and fail-soft: no document, no head,
 * or a throwing DOM all no-op rather than breaking the tab bar.
 */

import { TAB_BAR_SELECTOR } from './webTabBarScroll';

/** The injected `<style>` element's id; doubles as the idempotence guard. */
export const TAB_BAR_SCROLLBAR_STYLE_ID = 'web-tab-bar-scrollbar';

/** Both scrollbar-suppression rules, scoped to the tab bar landmark only. */
export const TAB_BAR_SCROLLBAR_CSS = `${TAB_BAR_SELECTOR}{scrollbar-width:none}${TAB_BAR_SELECTOR}::-webkit-scrollbar{display:none}`;

/** The slice of a `<style>` element this helper writes. */
interface TabBarStyleElementLike {
  id: string;
  textContent: string | null;
}

/** The slice of `document` this helper needs. */
export interface TabBarStyleDocumentLike {
  getElementById(id: string): TabBarStyleElementLike | null;
  createElement(tagName: string): TabBarStyleElementLike;
  head: { appendChild(el: TabBarStyleElementLike): unknown } | null;
}

/**
 * Ensure the tab-bar scrollbar stylesheet is present in `doc`.
 *
 * Returns `true` when this call inserted it, `false` for every no-op case:
 * no document, no `<head>`, already present, or a throwing DOM.
 */
export function ensureWebTabBarScrollbarStyle(
  doc: TabBarStyleDocumentLike | null | undefined
): boolean {
  if (!doc?.head) return false;
  try {
    if (doc.getElementById(TAB_BAR_SCROLLBAR_STYLE_ID)) return false;
    const style = doc.createElement('style');
    style.id = TAB_BAR_SCROLLBAR_STYLE_ID;
    style.textContent = TAB_BAR_SCROLLBAR_CSS;
    doc.head.appendChild(style);
    return true;
  } catch {
    return false;
  }
}
