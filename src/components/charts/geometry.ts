/**
 * Chart geometry.
 *
 * Pure maths, no rendering. Kept separate from the components so the scale
 * maths — which is where chart bugs actually live — can be unit-tested without
 * mounting anything.
 *
 * Every export here is used by a chart. Axis *label* formatting deliberately
 * does not live in this file: it belongs to `src/lib/format`, and a second
 * formatter is how the same figure comes to render two ways on one screen.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Scale {
  (value: number): number;
  domain: [number, number];
  range: [number, number];
  ticks: number[];
}

/**
 * A "nice" axis: the tick step is rounded to 1/2/5 × 10^n so labels read
 * 0, 25, 50 rather than 0, 23.7, 47.3, which is what a naive
 * `max / 4` produces and why so many hand-rolled charts look amateur.
 */
export function niceTicks(min: number, max: number, targetCount = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
    return [min || 0];
  }
  const span = max - min;
  const rawStep = span / Math.max(1, targetCount);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;

  const first = Math.ceil(min / step) * step;
  const ticks: number[] = [];
  for (let v = first; v <= max + step * 1e-9; v += step) {
    // Re-round to kill floating point dust like 0.30000000000000004.
    ticks.push(Number(v.toPrecision(12)));
  }
  return ticks.length ? ticks : [max];
}

/** Linear scale mapping `domain` onto `range`. */
export function linearScale(domain: [number, number], range: [number, number]): Scale {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  const span = d1 - d0;
  const scale = (value: number): number => {
    if (span === 0) return (r0 + r1) / 2;
    return r0 + ((value - d0) / span) * (r1 - r0);
  };
  scale.domain = domain;
  scale.range = range;
  scale.ticks = niceTicks(d0, d1);
  return scale;
}

/**
 * A time axis that always includes the domain endpoints as ticks, so the
 * chart's first and last buckets are always labelled even when the tick
 * algorithm would skip them.
 */
export function timeScale(
  domain: [number, number],
  range: [number, number],
  targetCount = 4
): Scale {
  const scale = linearScale(domain, range);
  const [t0, t1] = domain;
  const step = (t1 - t0) / Math.max(1, targetCount);
  const ticks: number[] = [];
  for (let i = 0; i <= targetCount; i++) ticks.push(t0 + step * i);
  scale.ticks = ticks;
  return scale;
}

/**
 * Chooses which buckets get an x-axis label.
 *
 * Labeling every bucket on a 90-day chart produces unreadable overlap, so
 * labels are thinned to what fits, and always include the first and last.
 */
export function selectTickIndices(count: number, maxLabels: number): number[] {
  if (count <= 0) return [];
  // Coerced to at least 1 and floored. A zero or negative budget divides to a
  // non-positive stride, and `i += stride` with a negative stride never
  // reaches `count` — the loop below would spin forever instead of returning.
  const limit = Math.max(1, Math.floor(maxLabels));
  if (count <= limit) return Array.from({ length: count }, (_, i) => i);
  const stride = Math.ceil(count / limit);
  const out: number[] = [];
  for (let i = 0; i < count; i += stride) out.push(i);
  const last = count - 1;
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

/** Straight polyline. Used where smoothing would imply data that isn't there. */
export function linearPath(points: readonly Point[]): string {
  if (points.length === 0) return '';
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${round(p.x)} ${round(p.y)}`).join(' ');
}

const round = (n: number) => Number(n.toFixed(2));

/**
 * Arc path for a donut segment.
 * Angles are in radians, 0 at 12 o'clock, increasing clockwise.
 */
export function arcPath(
  cx: number,
  cy: number,
  outerRadius: number,
  innerRadius: number,
  startAngle: number,
  endAngle: number
): string {
  // A zero-length arc renders as nothing in SVG; nudge it so a single
  // 100%-share segment still draws.
  const sweep = Math.max(endAngle - startAngle, 0.0001);
  const largeArc = sweep > Math.PI ? 1 : 0;

  const p = (r: number, a: number): Point => ({
    x: cx + r * Math.sin(a),
    y: cy - r * Math.cos(a),
  });

  const o0 = p(outerRadius, startAngle);
  const o1 = p(outerRadius, startAngle + sweep);
  const i1 = p(innerRadius, startAngle + sweep);
  const i0 = p(innerRadius, startAngle);

  return [
    `M ${round(o0.x)} ${round(o0.y)}`,
    `A ${outerRadius} ${outerRadius} 0 ${largeArc} 1 ${round(o1.x)} ${round(o1.y)}`,
    `L ${round(i1.x)} ${round(i1.y)}`,
    `A ${innerRadius} ${innerRadius} 0 ${largeArc} 0 ${round(i0.x)} ${round(i0.y)}`,
    'Z',
  ].join(' ');
}

/**
 * Nearest point to an x position, for the scrubber.
 *
 * A worklet: the chart calls it from `useAnimatedProps` and from the pan
 * gesture's `onUpdate`, both of which run on the UI runtime. Without the
 * directive the UI runtime finds a remote JS function there and throws
 * "Tried to synchronously call a Remote Function" the moment a chart with
 * data mounts — a red box in development and a dead scrubber in release.
 */
export function nearestIndex(xs: readonly number[], target: number): number {
  'worklet';
  if (xs.length === 0) return -1;
  let best = 0;
  let bestDistance = Math.abs((xs[0] ?? 0) - target);
  for (let i = 1; i < xs.length; i++) {
    const d = Math.abs((xs[i] ?? 0) - target);
    if (d < bestDistance) {
      best = i;
      bestDistance = d;
    }
  }
  return best;
}
