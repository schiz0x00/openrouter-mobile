/**
 * Reveal the active pill in the web tab bar.
 *
 * The bar scrolls horizontally on narrow screens, and the active tab is not
 * necessarily in view on a direct load (`/settings` is the last one). After
 * hydration the layout calls this once per route change: it finds the bar by
 * its navigation landmark (`role="navigation"` + `aria-label="Main"`, the
 * same attributes `TabList` renders) and the active pill by `aria-current`,
 * then scrolls the *bar* — never the window — so a deep link does not move
 * the page.
 *
 * The logic takes a document-like object rather than reading the global
 * `document`, so it is unit-testable with a fake DOM in the node test
 * environment, where there is no document for an effect to find. Missing
 * nodes are a no-op (returns `false`), as is an already-visible pill.
 */

/** The landmark the web `TabList` renders; keep in step with `_layout.web.tsx`. */
export const TAB_BAR_SELECTOR = '[role="navigation"][aria-label="Main"]';

/** The attribute the focused pill carries; keep in step with `_layout.web.tsx`. */
export const ACTIVE_TAB_SELECTOR = '[aria-current="page"]';

interface RectLike {
  left: number;
  right: number;
  width: number;
}

/** The slice of an element this helper reads: a pill's box. */
export interface ActivePillLike {
  getBoundingClientRect(): RectLike;
}

/** The slice of the bar element this helper reads and scrolls. */
export interface TabBarLike extends ActivePillLike {
  scrollLeft: number;
  querySelector(selector: string): ActivePillLike | null;
}

/** The slice of `document` this helper reads. */
export interface TabBarDocumentLike {
  querySelector(selector: string): TabBarLike | null;
}

/**
 * Centre the active pill in the bar if it is scrolled out of view.
 *
 * Returns `true` when the bar was scrolled, `false` for every no-op case:
 * no document, no bar, no active pill, or the pill already fully visible.
 */
export function scrollActivePillIntoView(doc: TabBarDocumentLike | null | undefined): boolean {
  if (!doc) return false;

  const bar = doc.querySelector(TAB_BAR_SELECTOR);
  if (!bar) return false;

  const active = bar.querySelector(ACTIVE_TAB_SELECTOR);
  if (!active) return false;

  const barRect = bar.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();
  if (activeRect.left >= barRect.left && activeRect.right <= barRect.right) return false;

  bar.scrollLeft += activeRect.left - barRect.left - (barRect.width - activeRect.width) / 2;
  return true;
}
