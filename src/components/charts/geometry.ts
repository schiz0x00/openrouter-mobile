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
/**
 * The "nice" step for a span: 1/2/5 × 10^n nearest above the raw step.
 * Single-sourced here so `niceTicks` and `domainMaxFor` can never disagree
 * about where the axis grid falls.
 */
function niceStep(span: number, targetCount: number): number {
  const rawStep = span / Math.max(1, targetCount);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  return (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
}

/**
 * The axis ceiling for a data max: extended up to the top nice tick, so the
 * peak sits *below* the highest labelled gridline instead of above it.
 * (`niceTicks(0, 1.2)` stops at 1.0; the domain must reach 1.5 for the
 * $1.20 peak to be readable against the scale.) A non-positive or non-finite
 * max has no scale to extend and falls back to 1 — callers gate tick labels
 * on `hasData`, so the fallback never invents a labelled range.
 */
export function domainMaxFor(max: number, targetCount = 4): number {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const step = niceStep(max, targetCount);
  if (!Number.isFinite(step) || step <= 0) return max;
  const extended = Math.ceil(max / step) * step;
  // Near MAX_VALUE the extension itself overflows to Infinity
  // (`ceil(1.7e308 / 5e307) * 5e307` = 2e308), which would collapse the
  // whole series onto the baseline. The raw finite max is the honest
  // ceiling there: the peak touches the top gridline instead of the axis
  // vanishing.
  if (!Number.isFinite(extended)) return max;
  // Re-round to kill floating point dust (0.004 must stay 0.004, not
  // 0.004000000000000001).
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
    // Near MAX_VALUE the accumulated tick — or the tolerance-extended
    // bound itself (`max + step * 1e-9` overflows to Infinity) — goes
    // non-finite: break rather than emit an `Infinity` tick label.
    if (!Number.isFinite(v)) break;
    // Re-round to kill floating point dust like 0.30000000000000004. But when
    // the accumulated value lands within tolerance of an endpoint, emit the
    // endpoint itself: on an all-negative axis the zero endpoint is reached
    // by repeated addition (-0.4 + 0.1 + …) and the residue (-2.77e-17) is
    // *smaller than the dust*, so `toPrecision(12)` faithfully preserves the
    // error as an exponential tick label instead of `$0`. `-0` normalises to
    // `0` so the exact-zero tick filter downstream sees it.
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
 * How many intervals a count axis may spread a small max over: no more
 * intervals than whole units in the data. `domainMaxFor`'s 1/2/5 step from
 * the raw max turns a busiest-bucket of 1–2 requests into half-request
 * ticks (`0, 0.5, 1`) — a day-one account should never see a fractional
 * request on its axis. Clamping the target count from `floor(max)` (and
 * the step to at least 1) keeps every tick integral; money and duration
 * axes keep fractional steps via `niceTicks`/`domainMaxFor`.
 */
function countTargetCount(max: number, targetCount: number): number {
  return Math.min(Math.max(1, targetCount), Math.max(1, Math.floor(max)));
}

/**
 * Integral domain ceiling for count axes: step at least 1, over at most
 * `countTargetCount(max, targetCount)` intervals. An integral ceiling
 * alone is not enough — `niceTicks(0, 1)` still steps by 0.5 — so count
 * axes must take their ticks from `countTicksFor`, which shares this step.
 */
export function countDomainMaxFor(max: number, targetCount = 4): number {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const step = Math.max(1, niceStep(max, countTargetCount(max, targetCount)));
  if (!Number.isFinite(step) || step <= 0) return Math.ceil(max);
  const extended = Math.ceil(max / step) * step;
  // Same MAX_VALUE overflow as `domainMaxFor`: the nice extension runs
  // past the largest finite double. Fall back to the raw ceiling.
  if (!Number.isFinite(extended)) return Math.ceil(max);
  return Number(extended.toPrecision(12));
}

/** Integral ticks for a count axis: `0` up to `countDomainMaxFor(max)`. */
export function countTicksFor(max: number, targetCount = 4): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0, 1];
  const step = Math.max(1, niceStep(max, countTargetCount(max, targetCount)));
  if (!Number.isFinite(step) || step <= 0) return [0, Math.ceil(max)];
  const extended = Math.ceil(max / step) * step;
  const domain = Number.isFinite(extended) ? Number(extended.toPrecision(12)) : NaN;
  const intervals = Math.round(domain / step);
  // A non-finite domain/intervals here looped `i <= Infinity` until the
  // array threw RangeError (V8) or hung (Hermes) mid-render. The honest
  // count axis at that magnitude is just its two endpoints.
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

/**
 * Straight polyline that breaks at every gap: a `null` point (an unmeasured
 * bucket) ends the current run, and the next measured point opens a new
 * `M` sub-path — so no segment ever bridges unreported buckets, as a plain
 * `linearPath` over the non-null points would. Leading, trailing and
 * consecutive nulls contribute nothing; an all-null (or empty) input is
 * `''`. A run of one measured point is a bare `M x y`, exactly as
 * `linearPath` draws a single point (the plot layer marks isolated points
 * with dots). With no nulls this is byte-identical to `linearPath`.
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
  /**
   * Inset in points along the arc, applied to *both* ends of the slice.
   * Adjacent slices sharing exact boundary points show the track through
   * the anti-aliased seam as a hairline gap; insetting each slice by
   * `deltaAngle = inset / midRadius` (clamped to at most a *quarter* of
   * the sweep, so at least half of any slice always draws) trades that
   * artefact for a deliberate, even separator. The quarter cap matters:
   * clamping at half the sweep collapsed every slice under ~0.45% of the
   * ring to a 0.0001rad hair at its midpoint — the small slice vanished
   * and only the grey track showed, contradicting the donut's reason for
   * existing ("small slices stay visible as thin arcs"). Defaults to 0 —
   * the exact shared-boundary path existing callers/tests were built on.
   */
  inset = 0
): string {
  const rawSweep = Math.max(endAngle - startAngle, 0);
  const midRadius = (outerRadius + innerRadius) / 2;
  const delta = inset > 0 && midRadius > 0 ? Math.min(inset / midRadius, rawSweep / 4) : 0;

  const p = (r: number, a: number): Point => ({
    x: cx + r * Math.sin(a),
    y: cy - r * Math.cos(a),
  });

  // A full-turn sweep: a single arc whose start and end points coincide is
  // omitted entirely by SVG semantics, so the "full ring" path would draw
  // nothing. Split into two half-turn arcs per radius (split at the
  // midpoint angle), honouring the inset at the seam ends so a caller
  // asking for a separator keeps the seam gap.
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
    // A zero-length arc renders as nothing in SVG; nudge it (centred on the
    // slice midpoint) so a zero-sweep segment still draws *something*.
    // Non-degenerate slices never reach here: the quarter-sweep inset cap
    // above guarantees at least half the sweep survives the inset.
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
