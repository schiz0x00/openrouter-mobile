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

/**
 * A bar whose `scrollLeft` behaves like a real element's: assignments are
 * clamped to `[0, maxScroll]` (content width minus the bar's client width).
 * A plain `{scrollLeft: 0}` field stored impossible values a browser never
 * would (a negative `-230`), pinning the *delta* the production code
 * computed instead of the position a browser would actually land on — and
 * staying green if the production code switched from `+=` to a bare
 * assignment, because both stored the same impossible number from `0`.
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

  it('centres a pill that is scrolled out of view to the left, from a reachable scroll position', () => {
    // Reachable state: the bar is already scrolled 250px (e.g. the user
    // swiped through the tabs and returns to an earlier one), so this pill —
    // content offset 152px — sits wholly past the bar's left edge at client
    // left -80. The production delta is -80 - 18 - (324 - 60) / 2 = -230,
    // applied *on top of* the current 250: the bar lands at 20, where the
    // pill's client box is -80 + (250 - 20) = 150…210, centred in the bar's
    // 18…342. Pinning the end position (through the clamping setter) is
    // what catches an assign-instead-of-increment regression: a bare
    // `scrollLeft = delta` would store -230, which the clamp folds to 0.
    const bar = fakeBar({ left: -80, right: -20, width: 60 }, undefined, {
      initialScrollLeft: 250,
    });
    const doc = fakeDocument(bar);

    expect(scrollActivePillIntoView(doc)).toBe(true);
    expect(bar.scrollLeft).toBe(20);
  });

  it('clamps to the start when centring a partially-off left-edge pill would scroll before the content', () => {
    // The first pill (content offset 8px) after a small 30px swipe: client
    // left = 8 - 30 + 18 = -4, so it hangs partially off the bar's left
    // edge (the bar starts at client 18). Centring wants a -154 delta
    // (-4 - 18 - (324 - 60) / 2), i.e. a raw scrollLeft of -124 — a value
    // no browser stores. The clamped end position is 0, where the pill's
    // client box is -4 + 30 = 26…86: fully visible, hard against the start
    // edge instead of centred. That clamped 0 is the position pinned here.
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

    // Bar missing (landmark renamed or not yet mounted): never throws.
    expect(scrollActivePillIntoView(fakeDocument(null))).toBe(false);

    // Bar present but nothing focused (a non-tab route): nothing to reveal.
    const barWithoutPill = fakeBar(null);
    expect(scrollActivePillIntoView(fakeDocument(barWithoutPill))).toBe(false);
    expect(barWithoutPill.scrollLeft).toBe(0);
  });
});
