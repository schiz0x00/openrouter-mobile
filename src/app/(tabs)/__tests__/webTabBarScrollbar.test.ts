/**
 * `webTabBarScrollbar` against a fake DOM: the real `document` does not
 * exist under RNTL, so the injection contract is pinned here and the
 * rendered `scrollbarWidth` style in `tabsLayout.test.tsx`.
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

/** Fake document whose `getElementById` reflects appended elements (the idempotence guard depends on it). */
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
    // Both engines covered, scoped to the bar only (a bare `*` rule would
    // hide every scrollbar in the app).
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
    // A remount must not stack duplicate stylesheets.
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
