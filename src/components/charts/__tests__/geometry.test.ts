/**
 * Chart geometry, pinned directly.
 *
 * This file's header promises the scale maths "can be unit-tested without
 * mounting anything" (charts#14) — and for a long time nothing did, which is
 * how the sub-cent tick collapse and the peak-above-the-top-gridline defects
 * shipped with no safety net. Every export that a chart's correctness rests
 * on is exercised here, including the edges the components only reach
 * through real data (a $0.004-max account, a one-bucket series, a slice the
 * inset would swallow whole).
 */

import {
  arcPath,
  domainMaxFor,
  linearScale,
  nearestIndex,
  niceTicks,
  selectTickIndices,
} from '../geometry';

/** The `M x y` start point of an arc path, as written. */
function startPoint(path: string): string {
  const match = /^M (\S+) (\S+)/.exec(path);
  return match ? `${match[1]} ${match[2]}` : '';
}

/** The large-arc flag of the first (`A`) command in an arc path. */
function largeArcFlag(path: string): string {
  const match = /A [\d.]+ [\d.]+ 0 (\d) \d/.exec(path);
  return match?.[1] ?? '';
}

describe('niceTicks', () => {
  it('keeps sub-cent steps distinct at max = 0.004 (charts#2)', () => {
    const ticks = niceTicks(0, 0.004);
    expect(ticks).toEqual([0, 0.001, 0.002, 0.003, 0.004]);
    expect(new Set(ticks).size).toBe(ticks.length);
  });

  it('returns the single value when min === max', () => {
    expect(niceTicks(5, 5)).toEqual([5]);
    expect(niceTicks(0, 0)).toEqual([0]);
  });

  it('does not emit ticks past a max that is below one step', () => {
    // rawStep = 0.001/4 = 0.00025 → nice step 0.0005, two steps fit.
    const ticks = niceTicks(0, 0.001);
    expect(ticks[0]).toBe(0);
    expect(ticks[ticks.length - 1]).toBeLessThanOrEqual(0.001);
    expect(ticks.length).toBeGreaterThan(1);
  });
});

describe('domainMaxFor (charts#3)', () => {
  it('extends to the top nice tick so the peak sits below the top gridline', () => {
    expect(domainMaxFor(1.2)).toBe(1.5);
    expect(niceTicks(0, domainMaxFor(1.2))[niceTicks(0, domainMaxFor(1.2)).length - 1]).toBe(1.5);
  });

  it('is never below the data max', () => {
    for (const max of [0.004, 0.001, 0.4, 1, 2.5, 999, 1_280_000, 3.7]) {
      expect(domainMaxFor(max)).toBeGreaterThanOrEqual(max);
    }
    expect(domainMaxFor(0.004)).toBe(0.004);
    expect(domainMaxFor(1)).toBe(1);
  });

  it('falls back to 1 for a zero, negative or non-finite max', () => {
    expect(domainMaxFor(0)).toBe(1);
    expect(domainMaxFor(-3)).toBe(1);
    expect(domainMaxFor(Number.NaN)).toBe(1);
    expect(domainMaxFor(Number.POSITIVE_INFINITY)).toBe(1);
  });
});

describe('linearScale', () => {
  it('returns the range midpoint for a zero-span domain', () => {
    const scale = linearScale([5, 5], [0, 100]);
    expect(scale(5)).toBe(50);
    expect(scale(999)).toBe(50);
    expect(scale(-999)).toBe(50);
  });

  it('maps endpoints and interior values linearly', () => {
    const scale = linearScale([0, 10], [100, 0]);
    expect(scale(0)).toBe(100);
    expect(scale(10)).toBe(0);
    expect(scale(2.5)).toBe(75);
  });
});

describe('selectTickIndices', () => {
  it('always includes the first and last bucket', () => {
    const picked = selectTickIndices(90, 4);
    expect(picked[0]).toBe(0);
    expect(picked[picked.length - 1]).toBe(89);
    expect(picked.length).toBeGreaterThan(1);
    expect(picked.length).toBeLessThanOrEqual(5);
  });

  it('labels every bucket when the budget covers the count', () => {
    expect(selectTickIndices(5, 10)).toEqual([0, 1, 2, 3, 4]);
    expect(selectTickIndices(1, 4)).toEqual([0]);
  });

  it('returns nothing for an empty axis and never spins on a zero budget', () => {
    expect(selectTickIndices(0, 4)).toEqual([]);
    // A zero/negative budget coerces to 1 label; the stride loop must still
    // terminate and include both ends.
    expect(selectTickIndices(10, 0)).toEqual([0, 9]);
    expect(selectTickIndices(10, -3)).toEqual([0, 9]);
  });
});

describe('arcPath', () => {
  const CX = 84;
  const CY = 84;
  const OUTER = 82;
  const INNER = 60;

  it('draws a full ring with the large-arc flag set', () => {
    const full = arcPath(CX, CY, OUTER, INNER, 0, Math.PI * 2);
    expect(full.startsWith('M ')).toBe(true);
    expect(largeArcFlag(full)).toBe('1');
    expect(full.endsWith('Z')).toBe(true);
  });

  it('sets the large-arc flag only past a half turn', () => {
    expect(largeArcFlag(arcPath(CX, CY, OUTER, INNER, 0, Math.PI * 1.5))).toBe('1');
    expect(largeArcFlag(arcPath(CX, CY, OUTER, INNER, 0, Math.PI / 2))).toBe('0');
  });

  it('insets both ends by deltaAngle = inset / midRadius', () => {
    const plain = arcPath(CX, CY, OUTER, INNER, 0, Math.PI / 2);
    const inset = arcPath(CX, CY, OUTER, INNER, 0, Math.PI / 2, 1);
    expect(startPoint(inset)).not.toBe(startPoint(plain));
    // 1pt at midRadius 71 → 0.0141 rad; the start moves clockwise off the
    // 12 o'clock point (x grows from cx).
    const [x] = startPoint(inset).split(' ').map(Number);
    expect(x).toBeGreaterThan(CX);
  });

  it('clamps a huge inset to half the sweep instead of inverting the arc', () => {
    const plain = arcPath(CX, CY, OUTER, INNER, 0, 1);
    const clamped = arcPath(CX, CY, OUTER, INNER, 0, 1, 10_000);
    // The start point moved inward (not past the end point): the arc
    // collapsed toward the midpoint rather than wrapping backwards.
    expect(startPoint(clamped)).not.toBe(startPoint(plain));
    const [x1, y1] = startPoint(clamped).split(' ').map(Number);
    const [px] = startPoint(plain).split(' ').map(Number);
    // Midpoint angle 0.5 rad puts x well past the plain start at angle 0.
    expect(x1).toBeGreaterThan(px ?? 0);
    expect(Number.isFinite(y1)).toBe(true);
  });

  it('still draws a zero-sweep segment (the single-slice case)', () => {
    const degenerate = arcPath(CX, CY, OUTER, INNER, 1, 1);
    expect(degenerate.startsWith('M ')).toBe(true);
    expect(degenerate.endsWith('Z')).toBe(true);
  });
});

describe('nearestIndex', () => {
  it('returns -1 for an empty axis', () => {
    expect(nearestIndex([], 10)).toBe(-1);
  });

  it('returns 0 for a single-bucket axis at any target', () => {
    expect(nearestIndex([42], 0)).toBe(0);
    expect(nearestIndex([42], 9999)).toBe(0);
  });

  it('picks the nearest bucket, including both endpoints', () => {
    const xs = [0, 10, 20, 30];
    expect(nearestIndex(xs, -50)).toBe(0);
    expect(nearestIndex(xs, 0)).toBe(0);
    expect(nearestIndex(xs, 13)).toBe(1);
    expect(nearestIndex(xs, 16)).toBe(2);
    expect(nearestIndex(xs, 30)).toBe(3);
    expect(nearestIndex(xs, 500)).toBe(3);
  });
});
