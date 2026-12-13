/**
 * The active-pill reveal for the web tab bar (`webTabBarScroll`), exercised
 * against a fake DOM.
 *
 * The layout effect that calls this reads the real `document`, which the
 * RNTL (node) environment does not have — so under `tabsLayout.test.tsx` the
 * effect always no-ops and the selector contract could silently rot: rename
 * the landmark label in `_layout.web.tsx` and `/settings` deep links stop
 * revealing their pill with no red test anywhere. These tests pin the exact
 * selector strings, the centring arithmetic, and every no-op arm behind a
 * document-like fake; `tabsLayout.test.tsx` pins the other half (the layout
 * actually renders that landmark and that `aria-current`).
 */

import {
  ACTIVE_TAB_SELECTOR,
  TAB_BAR_SELECTOR,
  scrollActivePillIntoView,
  type TabBarLike,
} from '../webTabBarScroll';

interface FakeRect {
  left: number;
  right: number;
  width: number;
}

function fakePill(rect: FakeRect): { getBoundingClientRect: () => FakeRect } {
  return { getBoundingClientRect: () => rect };
}

function fakeBar(
  pillRect: FakeRect | null,
  barRect: FakeRect = { left: 18, right: 342, width: 324 }
) {
  const bar: TabBarLike & { queriedSelectors: string[] } = {
    scrollLeft: 0,
    queriedSelectors: [],
    getBoundingClientRect: () => barRect,
    querySelector: (selector: string) => {
      bar.queriedSelectors.push(selector);
      return pillRect ? fakePill(pillRect) : null;
    },
  };
  return bar;
}

function fakeDocument(bar: TabBarLike | null) {
  const doc = {
    queriedSelectors: [] as string[],
    querySelector: (selector: string) => {
      doc.queriedSelectors.push(selector);
      return bar;
    },
  };
  return doc;
}

describe('scrollActivePillIntoView', () => {
  it('pins the landmark and active-pill selectors the layout renders', () => {
    // These strings are the contract with `_layout.web.tsx`: the bar is
    // `role="navigation"` + `aria-label="Main"` and the focused pill carries
    // `aria-current="page"`. A rename on either side must fail here or in
    // `tabsLayout.test.tsx`, not silently on a deep link.
    expect(TAB_BAR_SELECTOR).toBe('[role="navigation"][aria-label="Main"]');
    expect(ACTIVE_TAB_SELECTOR).toBe('[aria-current="page"]');
  });

  it('centres a pill that is scrolled out of view to the right', () => {
    // `/settings` on a 360px phone: the pill sits wholly past the bar's
    // right edge, so the bar must scroll it to the centre.
    const bar = fakeBar({ left: 400, right: 460, width: 60 });
    const doc = fakeDocument(bar);

    expect(scrollActivePillIntoView(doc)).toBe(true);
    expect(doc.queriedSelectors).toEqual([TAB_BAR_SELECTOR]);
    expect(bar.queriedSelectors).toEqual([ACTIVE_TAB_SELECTOR]);
    // scrollLeft += 400 - 18 - (324 - 60) / 2 = 250.
    expect(bar.scrollLeft).toBe(250);
  });

  it('centres a pill that is scrolled out of view to the left', () => {
    const bar = fakeBar({ left: -80, right: -20, width: 60 });
    const doc = fakeDocument(bar);

    expect(scrollActivePillIntoView(doc)).toBe(true);
    // scrollLeft += -80 - 18 - (324 - 60) / 2 = -230 (the browser clamps the
    // stored value; the delta is what is pinned here).
    expect(bar.scrollLeft).toBe(-230);
  });

  it('does not scroll when the active pill is already fully visible', () => {
    const bar = fakeBar({ left: 100, right: 160, width: 60 });
    const doc = fakeDocument(bar);

    expect(scrollActivePillIntoView(doc)).toBe(false);
    expect(bar.scrollLeft).toBe(0);
  });

  it('no-ops when there is no document, no bar, or no active pill', () => {
    expect(scrollActivePillIntoView(undefined)).toBe(false);
    expect(scrollActivePillIntoView(null)).toBe(false);

    // Bar missing (landmark renamed or not yet mounted): never throws.
    expect(scrollActivePillIntoView(fakeDocument(null))).toBe(false);

    // Bar present but nothing focused (a non-tab route): nothing to reveal.
    const barWithoutPill = fakeBar(null);
    expect(scrollActivePillIntoView(fakeDocument(barWithoutPill))).toBe(false);
    expect(barWithoutPill.scrollLeft).toBe(0);
  });
});
