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

  // Below one cent: show real precision rather than a lie.
  if (abs > 0 && abs < 0.01) {
    const digits = Math.min(10, Math.ceil(-Math.log10(abs)) + 2);
    return `${sign}${symbol}${abs.toFixed(digits)}${withUnit ? ` ${USD}` : ''}`;
  }

  const fractionDigits = abs < 1 ? 4 : 2;
  return `${sign}${symbol}${abs.toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}${withUnit ? ` ${USD}` : ''}`;
}

/** `1.2K`, `3.4M`, `1.1B`. Keeps one decimal below 10 and none above 100. */
export function compactNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs < 1000) return String(value);
  const units: Array<[number, string]> = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [threshold, suffix] of units) {
    if (abs >= threshold) {
      const scaled = value / threshold;
      const digits = Math.abs(scaled) < 10 ? 1 : 0;
      return `${scaled.toFixed(digits)}${suffix}`;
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
  const { decimals = ratio !== null && ratio !== undefined && Math.abs(ratio) < 0.01 ? 2 : 1, withSign = false } =
    options;
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  const pct = ratio * 100;
  const sign = withSign && pct > 0 ? '+' : '';
  if (pct !== 0 && Math.abs(pct) < 0.1) return `${sign}<0.1%`;
  return `${sign}${pct.toFixed(decimals)}%`;
}

/** A ratio already expressed 0..100. */
export function formatPercentValue(pct: number | null | undefined, decimals = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  if (pct !== 0 && Math.abs(pct) < 0.1) return '<0.1%';
  return `${pct.toFixed(decimals)}%`;
}

/** `1.2 s`, `840 ms`, `2 m 05 s`. Latency is stored in milliseconds. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} m ${String(seconds).padStart(2, '0')} s`;
}

/** Requests-per-second, from a count and a window in seconds. */
export function formatThroughput(count: number, windowSeconds: number): string {
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return '—';
  const perSecond = count / windowSeconds;
  if (perSecond >= 1) return `${perSecond.toFixed(perSecond < 10 ? 1 : 0)}/s`;
  const perMinute = perSecond * 60;
  if (perMinute >= 1) return `${perMinute.toFixed(perMinute < 10 ? 1 : 0)}/min`;
  return `${(perMinute * 60).toFixed(0)}/hr`;
}

/** `sk-or-v1-0e6…1c96`, or a passthrough for already-redacted labels. */
export function formatKeyLabel(label: string | null | undefined): string {
  if (!label) return '—';
  return label;
}

/** Guards against `null`/`undefined`/`NaN` in arithmetic-heavy display paths. */
export function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}
