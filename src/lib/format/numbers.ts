/**
 * Number, money and token formatting.
 *
 * OpenRouter reports every money value as a plain USD float that can be zero,
 * sub-cent, or very large. Naive `toFixed(2)` renders every real cost as
 * "$0.00", which is the fastest way to make a spending dashboard look broken.
 *
 * The bands below are spec §6.5's table, which is binding and was checked
 * against the reference implementation in `[product-ux §3.4]`:
 *
 *   | input       | output        |
 *   |-------------|---------------|
 *   | 0           | `$0.00`       |
 *   | 0.0004      | `<$0.01`      | never `$0.00` for a real spend
 *   | 0.4821      | `$0.4821`     | 4 dp — sub-cent is where LLM pricing lives
 *   | 12.3456     | `$12.35`      | 2 dp — the everyday case
 *   | 999.994     | `$999.99`     |
 *   | 1000        | `$1K`         | 3 significant figures
 *   | 1284.3917   | `$1.28K`      |
 *   | 1284000     | `$1.28M`      |
 *   | -42.5       | `-$42.50`     |
 *
 * Below a cent `formatMoney` answers with a **bound**, not an amount, because a
 * bound is true of every value it covers while a rounded amount is true of none.
 * The exact figure for a sub-cent value is `formatExact`, the "…" affordance the
 * same spec defines for a KPI tile — a different function on purpose, so a
 * column of costs can never show nine decimal places and a single row can still
 * show the real one.
 *
 * All of these are pure functions so they can be unit-tested without a renderer.
 */

const USD = 'USD';

export interface MoneyOptions {
  /**
   * Render `$1.23K` instead of `$1,234.39`. **On by default** at and above
   * $1,000.
   *
   * §6.5's table is this function's contract and it has no "when asked" column:
   * three of its rows are compact (`1000 → $1K`, `1284.3917 → $1.28K`,
   * `1284000 → $1.28M`), which is only true of the default path. Leaving
   * compaction opt-in meant the one documented output for `1000` was the one
   * thing `formatMoney(1000)` never produced. Pass `false` where a grouped
   * figure is genuinely wanted (a field the reader is comparing digit by
   * digit); pass `decimals` and the exact form is used anyway.
   */
  compact?: boolean;
  /** Drop the `$`. */
  bare?: boolean;
  /** Force a fixed number of decimals, overriding the adaptive bands. */
  decimals?: number;
  /** Append ` USD`. */
  withUnit?: boolean;
}

/**
 * Formats a USD amount. Band table above; see spec §6.5.
 *
 * `withUnit` is honoured on **every** path. It used to be applied on the compact
 * and adaptive branches and skipped on the `decimals` branch, so the one call
 * that asked for both got a figure with no unit on it — which is how a
 * "USD" label ends up next to a number that does not say what it is in.
 */
export function formatMoney(value: number | null | undefined, options: MoneyOptions = {}): string {
  const { compact = true, bare = false, decimals, withUnit = false } = options;
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';

  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const symbol = bare ? '' : '$';
  const unit = withUnit ? ` ${USD}` : '';

  if (decimals !== undefined) {
    return `${sign}${symbol}${abs.toLocaleString('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })}${unit}`;
  }

  // A bound, not an amount: `$0.00` for a spend that happened reads as "free",
  // and no number of decimals between "false zero" and "a full column of
  // trailing zeros" is honest for a value this small. Unsigned because it is a
  // statement about magnitude, not about direction — `-$0.01` would be a
  // different claim entirely. `formatExact` is where the signed figure lives.
  if (abs > 0 && abs < 0.01) return `<${symbol}0.01`;

  if (compact && abs >= 1000) {
    return `${sign}${symbol}${compactNumber(abs)}${unit}`;
  }

  // Zero is not a sub-cent value; it is zero. Four places up to a dollar
  // because that is where LLM pricing lives; two above it.
  const fractionDigits = abs === 0 || abs >= 1 ? 2 : 4;
  return `${sign}${symbol}${abs.toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}${unit}`;
}

/**
 * The exact, unrounded figure — spec §6.5's "always-precise mode", the `…`
 * affordance a KPI tile opens to "copy the exact number".
 *
 * Split out of `formatMoney` rather than deleted from it, and that is the whole
 * point: below a cent a column of costs must show `<$0.01`, but a *single*
 * figure a user asked to inspect still has to name what was actually spent. A
 * single cached prompt token costs ~$0.0000002, and rounding that away in the
 * only function that formats money is how a real figure becomes `$0.00`.
 *
 * Shares `formatMoney`'s bands above a cent, so the two can never disagree
 * about `$12.35`, and carries two details of its own below one:
 *
 *   - Enough decimal places to represent the value, with the padding zeros
 *     dropped — `ceil(-log10(x)) + 1` significant digits, which is one short of
 *     the places `x` actually occupies.
 *   - Exponential notation below `5e-13`, the floor under which `toFixed`
 *     returns `"0"`. There is no decimal rendering that small, so an exponent is
 *     the only honest option left and it still names the magnitude.
 */
export function formatExact(value: number | null | undefined, options: MoneyOptions = {}): string {
  const { bare = false, withUnit = false } = options;
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';

  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const symbol = bare ? '' : '$';
  const unit = withUnit ? ` ${USD}` : '';

  if (abs > 0 && abs < 0.01) {
    if (abs < 5e-13) return `${sign}${symbol}${abs.toExponential(1)}${unit}`;
    const digits = Math.min(20, Math.max(4, Math.ceil(-Math.log10(abs)) + 1));
    const text = abs.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '');
    return `${sign}${symbol}${text}${unit}`;
  }

  return formatMoney(value, options);
}

/**
 * `1.23K`, `3.46M`, `1.11B`. **Three significant figures** below 100 and none
 * at or above it, per §6.5's `1000 → $1K` / `1284.3917 → $1.28K` /
 * `1284000 → $1.28M` rows. One decimal rendered `1284000` as `$1.3M`, which
 * overstates the account balance by 1.5% — on the hero number.
 *
 * Above 100 the third digit is dropped for width, exactly as before: `15K`, not
 * `15.00K`.
 */
export function compactNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs < 1000) return String(value);
  const units: [number, string][] = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (let index = 0; index < units.length; index += 1) {
    const [threshold, suffix] = units[index]!;
    if (abs >= threshold) {
      const scaled = value / threshold;
      // `Number(...)` after the rounding is what drops the padding zeros: it is
      // what turns 1.28's "1.28" and 1.00's "1.00" into the widths the spec
      // asks for without a second, differently-implemented trim.
      const digits = Math.abs(scaled) < 100 ? 2 : 0;
      const rounded = Number(scaled.toFixed(digits));
      // Rounding can carry into the next unit: 999,999 scales to 1000.00K, and
      // "1000K" is both wider than the figure it replaces and a unit nobody
      // reads. One promotion step fixes the whole family (999.999M, 999.999B),
      // and the loop keeps `1e15`-and-up on the largest unit that exists rather
      // than inventing a suffix.
      const larger = units[index - 1];
      if (Math.abs(rounded) >= 1000 && larger) {
        const promoted = value / larger[0];
        const promotedDigits = Math.abs(promoted) < 100 ? 2 : 0;
        return `${Number(promoted.toFixed(promotedDigits))}${larger[1]}`;
      }
      return `${rounded}${suffix}`;
    }
  }
  return String(value);
}

/** `1,234,567` with grouping. */
export function formatInteger(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

/** Token counts: exact under 10k, compact above. */
export function formatTokens(value: number | null | undefined, compact = true): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (compact && Math.abs(value) >= 10_000) return compactNumber(value);
  return formatInteger(value);
}

/** `0.42%`, `1.2%`, `12%`, `—`. Guarded against a zero denominator. */
export function formatPercent(
  ratio: number | null | undefined,
  options: { decimals?: number; withSign?: boolean } = {}
): string {
  const { withSign = false } = options;
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';

  const pct = ratio * 100;
  // `+` only for a positive: a negative already carries its own `-` through
  // `toFixed`, so prefixing one would produce `+-12.0%`.
  const sign = withSign && pct > 0 ? '+' : '';
  const abs = Math.abs(pct);

  // The bound is only for values that would otherwise round to a flat "0.0%".
  // A real 0.01% must survive as 0.01%, not be flattened into "<0.1%". The
  // direction is kept in front of it, because a bound rendered unsigned turns a
  // 3% *drop* into what reads as a tiny positive — the opposite of the delta the
  // pill exists to show.
  if (abs > 0 && abs < 0.01) return `${pct < 0 ? '-' : sign}<0.01%`;

  if (options.decimals !== undefined) {
    const places = Math.max(0, Math.trunc(options.decimals));
    const resolution = 10 ** -places;
    // A share that would round to a flat "0%" at the requested precision is
    // still a real share — 0.4 % of a spend breakdown is not nothing, and
    // printing "0%" next to a bar that has length states the opposite. The
    // bound is the same answer the adaptive path gives below 0.01 %, carried
    // into fixed-precision mode, with the direction kept in front of it.
    if (abs > 0 && abs < resolution) return `${pct < 0 ? '-' : sign}<${resolution}%`;
    return `${sign}${pct.toFixed(places)}%`;
  }
  if (abs === 0) return `${sign}0%`;
  if (abs < 1) return `${sign}${pct.toFixed(2)}%`;
  if (abs < 100) return `${sign}${pct.toFixed(1)}%`;
  return `${sign}${pct.toFixed(0)}%`;
}

/** A ratio already expressed 0..100. */
export function formatPercentValue(pct: number | null | undefined, decimals = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  // Signed for the same reason as `formatPercent`'s bound: an unsigned `<0.1%`
  // on a negative delta states the opposite of what happened.
  if (pct !== 0 && Math.abs(pct) < 0.1) return `${pct < 0 ? '-' : ''}<0.1%`;
  return `${pct.toFixed(decimals)}%`;
}

/**
 * A chart axis tick, in the fewest characters that still identify the value.
 *
 * Lives here, not in the chart, for the same reason every other number does: a
 * second formatter is how the same figure comes to render two ways on one
 * screen. §6.5: "1 significant figure above the max" — `$0 / $2.5K / $5K`,
 * never `$0 / $2,500 / $5,000`. Zero and sub-cent are named here rather than
 * left to `formatMoney` because an axis runs them into the top-left corner,
 * where `$0.0000042` is a collision rather than a fact.
 */
export function formatTickValue(value: number, kind: 'money' | 'count' = 'count'): string {
  if (kind === 'money') {
    const abs = Math.abs(value);
    if (abs === 0) return '$0';
    if (abs < 0.01) return '<$0.01';
    return formatMoney(value, { compact: true });
  }
  if (value === 0) return '0';
  return compactNumber(value);
}

/** `1.2 s`, `840 ms`, `2 m 05 s`. Latency is stored in milliseconds. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;

  // Round to whole seconds *first*, then decompose. Rounding the components
  // independently let 59_999 ms decompose to "1 m 60 s", and made 9_999 ms
  // print "10.0 s" while 10_000 ms printed "10 s".
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    // A decimal only while the sub-second remainder is actually carrying
    // information: "1.5 s" is a measurement, "42.0 s" is padding.
    return totalSeconds < 10 && ms % 1000 !== 0
      ? `${(ms / 1000).toFixed(1)} s`
      : `${totalSeconds} s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} m ${String(seconds).padStart(2, '0')} s`;
}

/** Requests-per-second, from a count and a window in seconds. */
export function formatThroughput(count: number, windowSeconds: number): string {
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return '—';
  const perSecond = count / windowSeconds;
  if (perSecond >= 1) return `${perSecond.toFixed(perSecond < 10 ? 1 : 0)}/s`;
  const perMinute = perSecond * 60;
  if (perMinute >= 1) return `${perMinute.toFixed(perMinute < 10 ? 1 : 0)}/min`;
  const perHour = perMinute * 60;
  if (perHour >= 1) return `${perHour.toFixed(perHour < 10 ? 1 : 0)}/hr`;
  // Below one per hour, rounding to "0/hr" would be a false zero.
  return '<1/hr';
}

/**
 * A rate with a unit, e.g. `42.5 tok/s` or `12.0 tps`.
 *
 * Never renders a non-zero rate as `0.0`: a tenth of a second is a real
 * measurement, and a fixed `toFixed(1)` reports it as nothing happened.
 */
export function formatRate(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.05) return `<0.1 ${unit}`;
  return `${value.toFixed(abs < 10 ? 1 : 0)} ${unit}`;
}

/**
 * A spend cap, as a label.
 *
 * `0` renders as "No limit", and that is a **defensive** reading rather than a
 * claim about the write routes: `limit` is documented as `number | null` with
 * `null` meaning unlimited `[credits-billing §limits]`, and every write route in
 * this client refuses `0` (`PUT limit_usd` requires `> 0`; a cap is cleared with
 * `DELETE`), so the app cannot itself produce a zero cap. A row that arrives
 * with one is therefore either a server-side default or a shape change, and
 * `$0.00` would assert the expensive thing — a cap that has been fully consumed
 * — about the one value that cannot mean it. `null` remains the documented
 * "no cap", and both render the same way.
 */
export function formatCap(limitUsd: number | null | undefined): string {
  if (limitUsd === null || limitUsd === undefined) return 'No limit';
  if (limitUsd === 0) return 'No limit';
  return formatMoney(limitUsd);
}

/**
 * Parses a money amount a human typed into a cap field.
 *
 * Strips everything that is not a digit or a decimal point, so `$`, a comma
 * group separator and a stray space are all tolerated rather than rejected.
 * Returns `null` for an empty field, which each caller must treat as "no cap
 * entered" — never as zero.
 */
export function parseAmountInput(raw: string): number | null {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  if (cleaned === '') return null;
  // **Refuse a malformed amount rather than concatenating its digits.** The
  // strip above is deliberately permissive so a pasted `"$1,234.50"` still
  // works, and the check has to run on the *raw* input rather than on
  // `cleaned`: `"1e3"` becomes `"13"` there, which is a perfectly valid number
  // thirteen times the amount that was typed, so a check on the cleaned string
  // cannot see the problem at all.
  //
  // This feeds spend **cap** fields, so a mis-parse silently removes a
  // containment control rather than merely looking odd. Only the characters
  // that may legitimately appear in a typed amount are allowed through, and
  // the result must still be a plain decimal: `Number` would otherwise accept
  // `"0x10"`, `"1e3"` and `"  "` as amounts.
  if (!/^[0-9.,\s$]*$/.test(raw)) return null;
  if (!/^\d*\.?\d*$/.test(cleaned) || cleaned === '.') return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}
