/**
 * Chart geometry: pure maths, no rendering, unit-testable without mounting.
 * Axis label formatting lives in `src/lib/format`, not here.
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
 * The "nice" step for a span: 1/2/5 × 10^n nearest above the raw step, so
 * labels read 0, 25, 50 rather than 0, 23.7, 47.3. Single-sourced so
 * `niceTicks` and the domain helpers agree on the grid.
 */
function niceStep(span: number, targetCount: number): number {
  const rawStep = span / Math.max(1, targetCount);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  return (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
}

/**
 * Axis ceiling: extended to the top nice tick so the peak sits below the
 * highest gridline. Non-positive/non-finite max falls back to 1.
 */
export function domainMaxFor(max: number, targetCount = 4): number {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const step = niceStep(max, targetCount);
  if (!Number.isFinite(step) || step <= 0) return max;
  const extended = Math.ceil(max / step) * step;
  // Near MAX_VALUE the extension overflows to Infinity; the raw max is the ceiling.
  if (!Number.isFinite(extended)) return max;
  // Re-round to kill floating-point dust.
  return Number(extended.toPrecision(12));
}

export function niceTicks(min: number, max: number, targetCount = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
    return [min || 0];
  }
  const step = niceStep(max - min, targetCount);
  if (!Number.isFinite(step) || step <= 0) return [min, max];
  const first = Math.ceil(min / step) * step;
  const ticks: number[] = [];
  let v = first;
  let guard = 0;
  while (v <= max + step * 1e-9 && guard++ < 10000) {
    // Near MAX_VALUE the bound overflows to Infinity; never emit such a tick.
    if (!Number.isFinite(v)) break;
    // Re-round dust; near an endpoint emit the endpoint itself, so an
    // all-negative axis ends in exact `0`, not a `-2.77e-17` residue.
    let tick = Number(v.toPrecision(12));
    if (Math.abs(v - min) <= step * 1e-9) {
      tick = min === 0 ? 0 : min;
    } else if (Math.abs(v - max) <= step * 1e-9) {
      tick = max === 0 ? 0 : max;
    }
    if (tick === 0) tick = 0;
    if (!Number.isFinite(tick)) break;
    ticks.push(tick);
    const next = v + step;
    if (next === v) break;
    v = next;
  }
  return ticks.length ? ticks : [max];
}

/**
 * Intervals for a count axis: at most one per whole unit, so a max of 1–2
 * never yields fractional-request ticks. Money/duration axes stay fractional.
 */
function countTargetCount(max: number, targetCount: number): number {
  return Math.min(Math.max(1, targetCount), Math.max(1, Math.floor(max)));
}

/**
 * Integral domain ceiling for count axes (step at least 1). Ticks must come
 * from `countTicksFor`, which shares this step; `niceTicks(0, 1)` steps by 0.5.
 */
function countStep(max: number, targetCount: number): number {
  return Math.max(1, niceStep(max, countTargetCount(max, targetCount)));
}

export function countDomainMaxFor(max: number, targetCount = 4): number {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const step = countStep(max, targetCount);
  if (!Number.isFinite(step) || step <= 0) return Math.ceil(max);
  const extended = Math.ceil(max / step) * step;
  // Same MAX_VALUE overflow as `domainMaxFor`; fall back to the raw ceiling.
  if (!Number.isFinite(extended)) return Math.ceil(max);
  return Number(extended.toPrecision(12));
}

/** Integral ticks for a count axis: `0` up to `countDomainMaxFor(max)`. */
export function countTicksFor(max: number, targetCount = 4): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0, 1];
  const step = countStep(max, targetCount);
  if (!Number.isFinite(step) || step <= 0) return [0, Math.ceil(max)];
  const extended = Math.ceil(max / step) * step;
  const domain = Number.isFinite(extended) ? Number(extended.toPrecision(12)) : NaN;
  const intervals = Math.round(domain / step);
  // Non-finite here would loop `i <= Infinity` mid-render; endpoints only.
  if (!Number.isFinite(domain) || !Number.isFinite(intervals)) {
    return [0, Math.ceil(max)];
  }
  const ticks: number[] = [];
  for (let i = 0; i <= intervals; i++) ticks.push(Number((i * step).toPrecision(12)));
  return ticks;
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

/** Time axis that always includes both domain endpoints as ticks. */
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

/** Buckets that get an x-axis label: thinned to fit, first and last always included. */
export function selectTickIndices(count: number, maxLabels: number): number[] {
  if (count <= 0) return [];
  // Budget coerced to >= 1: a non-positive stride would never reach `count`.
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

/**
 * Straight polyline breaking at every `null` (unmeasured bucket): each run
 * opens a new `M`, so no segment bridges a gap. With no nulls, byte-identical
 * to `linearPath`.
 */
export function linearPathWithGaps(points: readonly (Point | null)[]): string {
  const parts: string[] = [];
  let inRun = false;
  for (const point of points) {
    if (point === null) {
      inRun = false;
      continue;
    }
    parts.push(`${inRun ? 'L' : 'M'} ${round(point.x)} ${round(point.y)}`);
    inRun = true;
  }
  return parts.join(' ');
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
  endAngle: number,
  // Inset (points) at both ends, clamped to a quarter of the sweep so at
  // least half of any slice draws. Defaults to 0 (exact shared boundaries).
  inset = 0
): string {
  const rawSweep = Math.max(endAngle - startAngle, 0);
  const midRadius = (outerRadius + innerRadius) / 2;
  const delta = inset > 0 && midRadius > 0 ? Math.min(inset / midRadius, rawSweep / 4) : 0;

  const p = (r: number, a: number): Point => ({
    x: cx + r * Math.sin(a),
    y: cy - r * Math.cos(a),
  });

  // Full turn: one arc with coincident endpoints draws nothing in SVG, so
  // split into two half-turn arcs per radius (honouring the seam inset).
  if (rawSweep >= Math.PI * 2 - 1e-6) {
    const effStart = startAngle + delta;
    const effEnd = endAngle - delta;
    const midAngle = (effStart + effEnd) / 2;
    const o0 = p(outerRadius, effStart);
    const oMid = p(outerRadius, midAngle);
    const o1 = p(outerRadius, effEnd);
    const i1 = p(innerRadius, effEnd);
    const iMid = p(innerRadius, midAngle);
    const i0 = p(innerRadius, effStart);
    const fmt = (pt: Point): string => `${round(pt.x)} ${round(pt.y)}`;
    return [
      `M ${fmt(o0)}`,
      `A ${outerRadius} ${outerRadius} 0 0 1 ${fmt(oMid)}`,
      `A ${outerRadius} ${outerRadius} 0 0 1 ${fmt(o1)}`,
      `L ${fmt(i1)}`,
      `A ${innerRadius} ${innerRadius} 0 0 0 ${fmt(iMid)}`,
      `A ${innerRadius} ${innerRadius} 0 0 0 ${fmt(i0)}`,
      'Z',
    ].join(' ');
  }

  let effectiveStart = startAngle + delta;
  let effectiveEnd = endAngle - delta;
  if (effectiveEnd - effectiveStart < 0.0001) {
    // Zero-length arcs draw nothing in SVG; nudge centred on the midpoint.
    const mid = (startAngle + endAngle) / 2;
    effectiveStart = mid - 0.00005;
    effectiveEnd = mid + 0.00005;
  }
  const sweep = effectiveEnd - effectiveStart;
  const largeArc = sweep > Math.PI ? 1 : 0;

  const o0 = p(outerRadius, effectiveStart);
  const o1 = p(outerRadius, effectiveEnd);
  const i1 = p(innerRadius, effectiveEnd);
  const i0 = p(innerRadius, effectiveStart);

  return [
    `M ${round(o0.x)} ${round(o0.y)}`,
    `A ${outerRadius} ${outerRadius} 0 ${largeArc} 1 ${round(o1.x)} ${round(o1.y)}`,
    `L ${round(i1.x)} ${round(i1.y)}`,
    `A ${innerRadius} ${innerRadius} 0 ${largeArc} 0 ${round(i0.x)} ${round(i0.y)}`,
    'Z',
  ].join(' ');
}

/**
 * Nearest point to an x position, for the scrubber. A worklet: the chart
 * calls it on the UI runtime, where a remote JS function would throw.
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
