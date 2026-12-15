/**
 * Centre the active pill in the web tab bar when it is scrolled out of view
 * (e.g. a `/settings` deep link on a narrow screen). Scrolls the bar, never
 * the window. Takes a document-like object (not the global `document`) so it
 * is testable with a fake DOM; missing nodes or an already-visible pill no-op.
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

/** Returns `true` when the bar was scrolled, `false` for every no-op case. */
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
