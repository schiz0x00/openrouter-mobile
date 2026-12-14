/**
 * The web tab bar's scrollbar suppression (`webTabBarScrollbar`), exercised
 * against a fake DOM.
 *
 * The layout effect that calls it reads the real `document`, which the RNTL
 * (node) environment does not have — so under `tabsLayout.test.tsx` the
 * effect always no-ops and the suppression could silently rot: rename the
 * bar landmark, drop a rule, or lose idempotence and desktop browsers grow
 * a classic scrollbar inside the 52px pill again with no red test anywhere.
 * These tests pin both rules, their scoping to the bar's landmark selector,
 * and the injection contract behind a document-like fake; the RNW-side
 * belt-and-braces (`scrollbarWidth` on the bar style) is pinned in
 * `tabsLayout.test.tsx` where the rendered style is visible.
 */

import { TAB_BAR_SELECTOR } from '../webTabBarScroll';
import {
  TAB_BAR_SCROLLBAR_CSS,
  TAB_BAR_SCROLLBAR_STYLE_ID,
  ensureWebTabBarScrollbarStyle,
  type TabBarStyleDocumentLike,
} from '../webTabBarScrollbar';

interface FakeStyleElement {
  id: string;
  textContent: string | null;
}

/**
 * A document whose `<head>` records appended elements and whose
 * `getElementById` reflects them — the two behaviours the helper's
 * idempotence guard depends on, neither of which a bare stub could catch a
 * regression in (an always-null `getElementById` would re-append on every
 * mount and stay green).
 */
function fakeDocument(options: { withHead?: boolean } = {}) {
  const appended: FakeStyleElement[] = [];
  const created: string[] = [];
  const doc: TabBarStyleDocumentLike = {
    getElementById: (id) => appended.find((el) => el.id === id) ?? null,
    createElement: (tagName) => {
      created.push(tagName);
      return { id: '', textContent: null };
    },
    head:
      options.withHead === false
        ? null
        : {
            appendChild: (el) => {
              appended.push(el as FakeStyleElement);
              return el;
            },
          },
  };
  return { doc, appended, created };
}

describe('ensureWebTabBarScrollbarStyle', () => {
  it('pins both suppression rules scoped to the tab bar landmark', () => {
    // `scrollbar-width` is the standard property (Firefox); the
    // `::-webkit-scrollbar` pseudo-element is the only way to hide the
    // classic scrollbar in Chrome. Both must be scoped to the bar — a bare
    // `*` or document-wide rule would hide every scrollbar in the app.
    expect(TAB_BAR_SCROLLBAR_CSS).toBe(
      `${TAB_BAR_SELECTOR}{scrollbar-width:none}${TAB_BAR_SELECTOR}::-webkit-scrollbar{display:none}`
    );
    expect(TAB_BAR_SELECTOR).toBe('[role="navigation"][aria-label="Main"]');
  });

  it('injects one style element carrying the rules', () => {
    const { doc, appended, created } = fakeDocument();

    expect(ensureWebTabBarScrollbarStyle(doc)).toBe(true);
    expect(created).toEqual(['style']);
    expect(appended).toHaveLength(1);
    expect(appended[0]?.id).toBe(TAB_BAR_SCROLLBAR_STYLE_ID);
    expect(appended[0]?.textContent).toBe(TAB_BAR_SCROLLBAR_CSS);
  });

  it('is idempotent: a second call appends nothing', () => {
    // The layout effect is mount-only, but a remount (theme gate re-render,
    // fast refresh) must not stack duplicate stylesheets in the document.
    const { doc, appended } = fakeDocument();

    expect(ensureWebTabBarScrollbarStyle(doc)).toBe(true);
    expect(ensureWebTabBarScrollbarStyle(doc)).toBe(false);
    expect(appended).toHaveLength(1);
  });

  it('no-ops when there is no document or no head, and never throws', () => {
    expect(ensureWebTabBarScrollbarStyle(undefined)).toBe(false);
    expect(ensureWebTabBarScrollbarStyle(null)).toBe(false);
    expect(ensureWebTabBarScrollbarStyle(fakeDocument({ withHead: false }).doc)).toBe(false);

    const throwing: TabBarStyleDocumentLike = {
      getElementById: () => {
        throw new Error('boom');
      },
      createElement: () => ({ id: '', textContent: null }),
      head: { appendChild: (el) => el },
    };
    expect(ensureWebTabBarScrollbarStyle(throwing)).toBe(false);
  });
});
