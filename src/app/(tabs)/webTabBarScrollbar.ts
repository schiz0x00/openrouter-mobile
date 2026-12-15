/**
 * Hide the classic scrollbar inside the floating web tab bar.
 *
 * The bar is a fixed-height horizontally scrolling pill; on desktop
 * browsers its scrollbar rendered inside the pill and clipped the pills.
 * `::-webkit-scrollbar` cannot be expressed via react-native-web styles,
 * so one stylesheet scoped to the bar's landmark (the same selector
 * `webTabBarScroll` uses) is injected. Idempotent and fail-soft: no
 * document, no head, or a throwing DOM all no-op.
 */

import { TAB_BAR_SELECTOR } from './webTabBarScroll';

/** The injected `<style>` element's id; doubles as the idempotence guard. */
export const TAB_BAR_SCROLLBAR_STYLE_ID = 'web-tab-bar-scrollbar';

/** Both suppression rules, scoped to the tab bar landmark only. */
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
 * Ensure the stylesheet is present in `doc`. Returns `true` when this call
 * inserted it, `false` for every no-op case (no doc/head, already present,
 * throwing DOM).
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
