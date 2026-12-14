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
  countDomainMaxFor,
  countTicksFor,
  domainMaxFor,
  linearPath,
  linearPathWithGaps,
  linearScale,
  nearestIndex,
  niceTicks,
  selectTickIndices,
  timeScale,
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

/** Outer-arc endpoints of an arc path: the `M` start and each outer `A` end. */
function outerArcEndpoints(path: string, outerRadius: number): [number, number][] {
  const start = /^M (-?[\d.]+) (-?[\d.]+)/.exec(path);
  const points: [number, number][] = start ? [[Number(start[1]), Number(start[2])]] : [];
  // The outer arcs come first, all at the outer radius; the inner arcs
  // follow the `L` to the inner radius and end the walk.
  for (const m of path.matchAll(/A ([\d.]+) [\d.]+ 0 \d \d (-?[\d.]+) (-?[\d.]+)/g)) {
    if (Number(m[1]) !== outerRadius) break;
    points.push([Number(m[2]), Number(m[3])]);
  }
  return points;
}

/** Angle (0 at 12 o'clock, clockwise) of a point around the test centre. */
function angleOf([x, y]: [number, number]): number {
  const a = Math.atan2(x - 84, -(y - 84));
  return a < 0 ? a + Math.PI * 2 : a;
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

  it('terminates when the step is below the float spacing at that magnitude', () => {
    // Regression: step is 50 but ulp(1e18) is 128, so `v += step` never
    // moves `v` — the old loop appended ticks forever (a hard freeze/ANR).
    // The unchanged-value break must end it after the first tick.
    expect(niceTicks(1e18, 1e18 + 128)).toEqual([1e18]);
  });

  it('emits an exact zero tick at the endpoint of an all-negative axis', () => {
    // Regression (#20): the zero endpoint is reached by repeated addition
    // (-0.4 + 0.1 + …) and the residue (-2.77e-17) survived `toPrecision(12)`
    // as an exponential tick label ("-$2.77556e-17") that inflated the axis
    // gutter. The endpoint must be emitted exactly so the `$0` tick exists.
    expect(niceTicks(-0.4, 0)).toEqual([-0.4, -0.3, -0.2, -0.1, 0]);
    expect(niceTicks(-0.04, 0)).toEqual([-0.04, -0.03, -0.02, -0.01, 0]);
    for (let cents = 2; cents <= 99; cents++) {
      const ticks = niceTicks(-cents / 100, 0);
      expect(ticks[ticks.length - 1]).toBe(0);
      expect(ticks.every((t) => t === 0 || Math.abs(t) > 1e-9)).toBe(true);
    }
  });

  it('snaps the accumulated endpoint on a positive axis too', () => {
    expect(niceTicks(0.1, 0.4)).toEqual([0.1, 0.2, 0.3, 0.4]);
  });

  it('breaks on a non-finite tick near MAX_VALUE instead of emitting Infinity', () => {
    // `max + step * 1e-9` itself overflows to Infinity at MAX_VALUE, so
    // the walk reached an Infinity tick and emitted it as a label.
    for (const max of [1e308, 1.7e308, Number.MAX_VALUE]) {
      const ticks = niceTicks(0, max);
      expect(ticks.every((t) => Number.isFinite(t))).toBe(true);
      expect(ticks[ticks.length - 1]).toBeLessThanOrEqual(max);
      expect(ticks[0]).toBe(0);
    }
    expect(niceTicks(0, Number.MAX_VALUE)).toEqual([0, 5e307, 1e308, 1.5e308]);
    // A domain handed to the scale is likewise finite now.
    expect(niceTicks(0, domainMaxFor(Number.MAX_VALUE)).every((t) => Number.isFinite(t))).toBe(
      true
    );
  });

  it('keeps fractional steps for money-sized domains', () => {
    // The count clamp must not leak into the generic axis: a $1 domain
    // legitimately steps by $0.50.
    expect(niceTicks(0, 1)).toEqual([0, 0.5, 1]);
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

  it('never overflows to Infinity near MAX_VALUE; returns the raw finite max', () => {
    // `ceil(1.7e308 / 5e307) * 5e307` = 2e308 → Infinity used to collapse
    // the whole series onto the baseline. The raw max is the ceiling.
    for (const max of [1e308, 1.6e308, 1.7e308, Number.MAX_VALUE]) {
      const domain = domainMaxFor(max);
      expect(Number.isFinite(domain)).toBe(true);
      expect(domain).toBeGreaterThanOrEqual(max);
    }
    expect(domainMaxFor(1.7e308)).toBe(1.7e308);
    expect(domainMaxFor(Number.MAX_VALUE)).toBe(Number.MAX_VALUE);
  });
});

describe('countDomainMaxFor / countTicksFor', () => {
  it('never produces fractional ticks for a peak of 1–2', () => {
    // The day-one failure: `niceTicks(0, 1)` steps by 0.5, so a brand-new
    // account's axis read "0.5 requests". Count ticks step by at least 1
    // over at most `floor(max)` intervals.
    expect(countTicksFor(1)).toEqual([0, 1]);
    expect(countTicksFor(2)).toEqual([0, 1, 2]);
    expect(countTicksFor(3)).toEqual([0, 1, 2, 3]);
    expect(countTicksFor(0.5)).toEqual([0, 1]);
  });

  it('extends to an integral ceiling at or above the max', () => {
    for (const max of [0.5, 1, 2, 3, 4, 7, 9, 11, 999]) {
      const domain = countDomainMaxFor(max);
      expect(domain).toBeGreaterThanOrEqual(max);
      expect(Number.isInteger(domain)).toBe(true);
      const ticks = countTicksFor(max);
      expect(ticks.every((t) => Number.isInteger(t))).toBe(true);
      expect(ticks[ticks.length - 1]).toBe(domain);
      expect(ticks[0]).toBe(0);
    }
    expect(countDomainMaxFor(7)).toBe(8);
    expect(countTicksFor(7)).toEqual([0, 2, 4, 6, 8]);
  });

  it('falls back to a [0, 1] axis for a zero, negative or non-finite max', () => {
    expect(countDomainMaxFor(0)).toBe(1);
    expect(countDomainMaxFor(-2)).toBe(1);
    expect(countDomainMaxFor(Number.NaN)).toBe(1);
    expect(countTicksFor(0)).toEqual([0, 1]);
    expect(countTicksFor(Number.NaN)).toEqual([0, 1]);
  });

  it('never overflows near MAX_VALUE: finite domain, endpoint-only ticks, no RangeError', () => {
    // The nice extension overflows to Infinity at these magnitudes, which
    // made `intervals` Infinity and the tick loop throw (V8) or hang
    // (Hermes) during render.
    for (const max of [1e308, 1.7e308, Number.MAX_VALUE]) {
      const domain = countDomainMaxFor(max);
      expect(Number.isFinite(domain)).toBe(true);
      expect(domain).toBeGreaterThanOrEqual(max);
      let ticks: number[] = [];
      expect(() => {
        ticks = countTicksFor(max);
      }).not.toThrow();
      expect(ticks.every((t) => Number.isFinite(t))).toBe(true);
      expect(ticks[0]).toBe(0);
    }
    expect(countDomainMaxFor(1.7e308)).toBe(Math.ceil(1.7e308));
    expect(countTicksFor(1.7e308)).toEqual([0, Math.ceil(1.7e308)]);
    expect(countTicksFor(Number.MAX_VALUE)).toEqual([0, Number.MAX_VALUE]);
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

describe('timeScale', () => {
  it('includes both domain endpoints and emits targetCount + 1 ticks', () => {
    // The contract the x-axis rests on: the first and last buckets are always
    // labelled, even where a nice-tick walk would skip the ends.
    const scale = timeScale([0, 100], [0, 500]);
    expect(scale.ticks).toEqual([0, 25, 50, 75, 100]);
    expect(scale.ticks).toHaveLength(5);
    expect(scale.domain).toEqual([0, 100]);
    expect(scale.range).toEqual([0, 500]);
    expect(scale(0)).toBe(0);
    expect(scale(50)).toBe(250);
    expect(scale(100)).toBe(500);
  });

  it('honours a custom targetCount, including a single interval', () => {
    expect(timeScale([1000, 2000], [0, 100], 2).ticks).toEqual([1000, 1500, 2000]);
    expect(timeScale([1000, 2000], [0, 100], 1).ticks).toEqual([1000, 2000]);
    // Millisecond timestamps on a divisible span end exactly on the domain.
    const t0 = Date.parse('2026-09-21T00:00:00.000Z');
    const t1 = t0 + 7 * 86_400_000;
    const ticks = timeScale([t0, t1], [0, 700], 7).ticks;
    expect(ticks).toHaveLength(8);
    expect(ticks[0]).toBe(t0);
    expect(ticks[ticks.length - 1]).toBe(t1);
  });

  it('keeps every tick at the single endpoint for a zero-span domain', () => {
    const scale = timeScale([5, 5], [0, 100]);
    expect(scale.ticks).toEqual([5, 5, 5, 5, 5]);
    // Zero span still maps through the linear midpoint, never NaN.
    expect(scale(5)).toBe(50);
  });
});

describe('linearPath', () => {
  it('returns an empty path for no points', () => {
    expect(linearPath([])).toBe('');
  });

  it('draws a single point as a bare moveto', () => {
    expect(linearPath([{ x: 4, y: 2 }])).toBe('M 4 2');
  });

  it('joins points with lineto commands and rounds coordinates to 2dp', () => {
    // Every time-series line is this string: one `M`, then an `L` per point,
    // each coordinate re-rounded (`Number(n.toFixed(2))`, so trailing zeros
    // collapse: `20.5`, not `20.50`).
    expect(
      linearPath([
        { x: 1.234, y: 5.678 },
        { x: 10, y: 20.5 },
        { x: -3.456, y: 0 },
      ])
    ).toBe('M 1.23 5.68 L 10 20.5 L -3.46 0');
  });
});

describe('linearPathWithGaps', () => {
  it('breaks the path at a null gap: a new M sub-path per measured run', () => {
    expect(
      linearPathWithGaps([
        { x: 10, y: 20 },
        { x: 20, y: 10 },
        null,
        { x: 30, y: 30 },
        { x: 40, y: 20 },
      ])
    ).toBe('M 10 20 L 20 10 M 30 30 L 40 20');
  });

  it('returns an empty path for empty and all-null inputs', () => {
    expect(linearPathWithGaps([])).toBe('');
    expect(linearPathWithGaps([null, null, null])).toBe('');
  });

  it('ignores leading, trailing and consecutive nulls', () => {
    expect(linearPathWithGaps([null, { x: 1, y: 2 }, null, null, { x: 3, y: 4 }, null])).toBe(
      'M 1 2 M 3 4'
    );
  });

  it('draws an isolated measured point as a bare moveto, like linearPath', () => {
    expect(linearPathWithGaps([null, { x: 5, y: 6 }, null])).toBe('M 5 6');
    expect(linearPathWithGaps([{ x: 5, y: 6 }])).toBe('M 5 6');
  });

  it('is byte-identical to linearPath when there are no gaps', () => {
    const points = [
      { x: 1.234, y: 5.678 },
      { x: 10, y: 20.5 },
      { x: -3.456, y: 0 },
    ];
    expect(linearPathWithGaps(points)).toBe(linearPath(points));
    expect(linearPathWithGaps(points)).toBe('M 1.23 5.68 L 10 20.5 L -3.46 0');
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

  it('draws a full ring as two half-turn arcs per radius, not one degenerate arc', () => {
    // A single arc with coincident endpoints is omitted entirely by SVG
    // semantics — the flag alone gave false confidence in a path that drew
    // nothing. The full turn must arrive as multiple arc commands whose
    // midpoint endpoint is distinct from the seam endpoints.
    const full = arcPath(CX, CY, OUTER, INNER, 0, Math.PI * 2);
    expect(full.startsWith('M ')).toBe(true);
    expect(full.endsWith('Z')).toBe(true);
    expect(full.match(/A /g)).toHaveLength(4);
    const outer = outerArcEndpoints(full, OUTER);
    expect(outer).toHaveLength(3);
    // Start and end meet at the seam (12 o'clock)…
    expect(outer[0]).toEqual(outer[2]);
    // …but the half-turn midpoint is a genuinely different point.
    expect(outer[1]).not.toEqual(outer[0]);
    const [midX, midY] = outer[1] ?? [0, 0];
    expect(midX).toBeCloseTo(CX, 0);
    expect(midY).toBeCloseTo(CY + OUTER, 0);
    // With an inset, the seam stays open: endpoints pulled apart by delta.
    const insetFull = arcPath(CX, CY, OUTER, INNER, 0, Math.PI * 2, 1);
    expect(insetFull.match(/A /g)).toHaveLength(4);
    const insetOuter = outerArcEndpoints(insetFull, OUTER);
    expect(insetOuter[0]).not.toEqual(insetOuter[2]);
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

  it('clamps a huge inset to a quarter of the sweep instead of inverting the arc', () => {
    const plain = arcPath(CX, CY, OUTER, INNER, 0, 1);
    const clamped = arcPath(CX, CY, OUTER, INNER, 0, 1, 10_000);
    // The start point moved inward (not past the end point), and stops at
    // the quarter-sweep angle (0.25 rad) — not the midpoint: at least half
    // of any slice's sweep always draws.
    expect(startPoint(clamped)).not.toBe(startPoint(plain));
    const outer = outerArcEndpoints(clamped, OUTER);
    const angles = outer.map(angleOf);
    const span = (angles[1] ?? 0) - (angles[0] ?? 0);
    expect(angles[0]).toBeCloseTo(0.25, 1);
    expect(span).toBeGreaterThanOrEqual(0.5 - 0.001);
    const [x1, y1] = startPoint(clamped).split(' ').map(Number);
    const [px] = startPoint(plain).split(' ').map(Number);
    expect(x1).toBeGreaterThan(px ?? 0);
    expect(Number.isFinite(y1)).toBe(true);
  });

  it('keeps a tiny slice visible: at least half its sweep draws under the inset', () => {
    // A 0.02 rad slice (~0.32% of the ring — under the old ~0.45% swallow
    // threshold) with the donut's 1pt inset: the inset angle (1/71 ≈
    // 0.0141 rad per side) exceeds half the sweep, so the old half-sweep
    // clamp collapsed it to a hair and the slice vanished behind the track.
    const sweep = 0.02;
    const path = arcPath(CX, CY, OUTER, INNER, 0, sweep, 1);
    const outer = outerArcEndpoints(path, OUTER);
    expect(outer).toHaveLength(2);
    // Distinct outer endpoints spanning at least half the slice's sweep.
    expect(outer[0]).not.toEqual(outer[1]);
    const start = angleOf(outer[0] ?? [0, 0]);
    const end = angleOf(outer[1] ?? [0, 0]);
    expect(end - start).toBeGreaterThanOrEqual(sweep / 2 - 0.001);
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
