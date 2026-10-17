/**
 * Number, money and token formatting.
 *
 * OpenRouter reports every money value as a plain USD float that can be zero,
 * sub-cent (a single cached prompt token is ~2e-7), or very large. Naive
 * `toFixed(2)` renders every real cost as "$0.00", which is the fastest way to
 * make a spending dashboard look broken. So:
 *
 *   - sub-cent values are shown in scientific-ish compact form ($0.0000042)
 *     rather than rounded to zero
 *   - values are always grouped for readability
 *   - token counts switch to compact notation past 10k, because a column of
 *     nine-digit integers is unreadable on a phone
 *
 * All of these are pure functions so they can be unit-tested without a renderer.
 */

const USD = 'USD';

export interface MoneyOptions {
  /** Render `$1.2K` instead of `$1,234.56`. */
  compact?: boolean;
  /** Drop the `$`. */
  bare?: boolean;
  /** Force a fixed number of decimals, overriding the adaptive default. */
  decimals?: number;
  /** Append ` USD`. */
  withUnit?: boolean;
}

/**
 * Formats a USD amount.
 *
 *   0            -> "$0.00"
 *   0.0000042    -> "$0.0000042"   (never silently rounded to $0.00)
 *   0.0042       -> "$0.0042"
 *   1.5          -> "$1.50"
 *   1234.5       -> "$1,234.50"
 *   1234567.89   -> "$1.23M"        (compact)
 */
export function formatMoney(value: number | null | undefined, options: MoneyOptions = {}): string {
  const { compact = false, bare = false, decimals, withUnit = false } = options;
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';

  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const symbol = bare ? '' : '$';

  if (decimals !== undefined) {
    return `${sign}${symbol}${abs.toLocaleString('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })}`;
  }

  if (compact && abs >= 1000) {
    return `${sign}${symbol}${compactNumber(abs)}${withUnit ? ` ${USD}` : ''}`;
  }

  // Below one cent: show exactly enough precision to represent the value,
  // never a rounded-up lie and never a trail of padding zeros. A single
  // cached prompt token (~$0.0000002) has to survive this intact.
  if (abs > 0 && abs < 0.01) {
    // `ceil(-log10(x))` is the count of significant digits, which is one short
    // of the decimal places x actually occupies (4.2e-6 needs 7, not 6), so
    // Round up and then drop the padding zeros it introduces. The ceiling has
    // to exceed the *smallest* value `toFixed` can still render at all: it
    // returns `"0"` for anything under 5e-13, which turned a real figure into
    // "$0" — a reported zero for spend that happened, on a screen whose whole
    // rule is that an unrenderable amount is never a zero. Below that floor
    // there is no decimal rendering, so exponential notation is the only honest
    // option and it still names the magnitude.
    const digits = Math.min(20, Math.max(4, Math.ceil(-Math.log10(abs)) + 1));
    if (abs < 5e-13) {
      return `${sign}${symbol}${abs.toExponential(1)}${withUnit ? ` ${USD}` : ''}`;
    }
    const text = abs.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '');
    return `${sign}${symbol}${text}${withUnit ? ` ${USD}` : ''}`;
  }

  // Zero is not a sub-cent value; it is zero.
  const fractionDigits = abs === 0 ? 2 : abs < 1 ? 4 : 2;
  return `${sign}${symbol}${abs.toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}${withUnit ? ` ${USD}` : ''}`;
}

/** `1.2K`, `3.4M`, `1.1B`. Keeps one decimal below 10 and none above 100. */
export function compactNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs < 1000) return String(value);
  const units: [number, string][] = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [threshold, suffix] of units) {
    if (abs >= threshold) {
      const scaled = value / threshold;
      // Keep one decimal while it carries information (12.5K must not become
      // 13K), then drop it once the number is wide enough not to need it.
      const digits = Math.abs(scaled) < 100 ? 1 : 0;
      return `${Number(scaled.toFixed(digits))}${suffix}`;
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
  const sign = withSign && pct > 0 ? '+' : '';
  const abs = Math.abs(pct);

  // The bound is only for values that would otherwise round to a flat "0.0%".
  // A real 0.01% must survive as 0.01%, not be flattened into "<0.1%".
  if (abs > 0 && abs < 0.01) return `${sign}<0.01%`;

  if (options.decimals !== undefined) {
    return `${sign}${pct.toFixed(options.decimals)}%`;
  }
  if (abs === 0) return `${sign}0%`;
  if (abs < 1) return `${sign}${pct.toFixed(2)}%`;
  if (abs < 100) return `${sign}${pct.toFixed(1)}%`;
  return `${sign}${pct.toFixed(0)}%`;
}

/** A ratio already expressed 0..100. */
export function formatPercentValue(pct: number | null | undefined, decimals = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  if (pct !== 0 && Math.abs(pct) < 0.1) return '<0.1%';
  return `${pct.toFixed(decimals)}%`;
}

/**
 * A chart axis tick, in the fewest characters that still identify the value.
 *
 * Lives here, not in the chart, for the same reason every other number does: a
 * second formatter is how the same figure comes to render two ways on one
 * screen. Zero and sub-cent are special-cased because an axis runs them into
 * the top-left corner, where `$0.0000042` is a collision rather than a fact.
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
 * `0` and `null` mean the same thing on every OpenRouter write route: the
 * upsert routes store `0` to mean "cleared", and `null` means "no cap". So
 * `$0.00` is never the right rendering — it reads as a cap that has been hit,
 * which is the opposite of what a zero row is.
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
