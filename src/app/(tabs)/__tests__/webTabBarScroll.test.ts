/**
 * Pins the selector strings and centring arithmetic of `webTabBarScroll`
 * against a fake DOM (the node test env has no real `document` for the
 * layout effect to find).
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

/**
 * A bar whose `scrollLeft` setter clamps like a real element's, so tests pin
 * the landed position (and catch an assign-instead-of-increment regression).
 */
function fakeBar(
  pillRect: FakeRect | null,
  barRect: FakeRect = { left: 18, right: 342, width: 324 },
  options: { initialScrollLeft?: number; maxScroll?: number } = {}
) {
  const maxScroll = options.maxScroll ?? 500;
  let storedScrollLeft = Math.min(maxScroll, Math.max(0, options.initialScrollLeft ?? 0));
  const bar: TabBarLike & { queriedSelectors: string[] } = {
    get scrollLeft() {
      return storedScrollLeft;
    },
    set scrollLeft(value: number) {
      storedScrollLeft = Math.min(maxScroll, Math.max(0, value));
    },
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
    expect(TAB_BAR_SELECTOR).toBe('[role="navigation"][aria-label="Main"]');
    expect(ACTIVE_TAB_SELECTOR).toBe('[aria-current="page"]');
  });

  it('centres a pill that is scrolled out of view to the right', () => {
    const bar = fakeBar({ left: 400, right: 460, width: 60 });
    const doc = fakeDocument(bar);

    expect(scrollActivePillIntoView(doc)).toBe(true);
    expect(doc.queriedSelectors).toEqual([TAB_BAR_SELECTOR]);
    expect(bar.queriedSelectors).toEqual([ACTIVE_TAB_SELECTOR]);
    // scrollLeft += 400 - 18 - (324 - 60) / 2.
    expect(bar.scrollLeft).toBe(250);
  });

  it('centres a pill that is scrolled out of view to the left, from a reachable scroll position', () => {
    // Bar already scrolled 250px; delta -230 lands at 20. A bare assignment
    // would store -230, which the clamp folds to 0 — pinning 20 catches it.
    const bar = fakeBar({ left: -80, right: -20, width: 60 }, undefined, {
      initialScrollLeft: 250,
    });
    const doc = fakeDocument(bar);

    expect(scrollActivePillIntoView(doc)).toBe(true);
    expect(bar.scrollLeft).toBe(20);
  });

  it('clamps to the start when centring a partially-off left-edge pill would scroll before the content', () => {
    // Centring wants a raw scrollLeft of -124; a browser clamps to 0, where
    // the pill is fully visible against the start edge.
    const bar = fakeBar({ left: -4, right: 56, width: 60 }, undefined, {
      initialScrollLeft: 30,
    });
    const doc = fakeDocument(bar);

    expect(scrollActivePillIntoView(doc)).toBe(true);
    expect(bar.scrollLeft).toBe(0);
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

    expect(scrollActivePillIntoView(fakeDocument(null))).toBe(false);

    const barWithoutPill = fakeBar(null);
    expect(scrollActivePillIntoView(fakeDocument(barWithoutPill))).toBe(false);
    expect(barWithoutPill.scrollLeft).toBe(0);
  });
});
