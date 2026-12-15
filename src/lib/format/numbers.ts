/**
 * Number, money and token formatting.
 *
 * Money bands: 0 -> `$0.00`; 0.0004 -> `<$0.01` (never `$0.00` for a real
 * spend); 0.4821 -> `$0.4821`; 12.3456 -> `$12.35`; 1000 -> `$1K`
 * (3 significant figures); 1284000 -> `$1.28M`; negatives keep sign.
 *
 * Below a cent `formatMoney` returns a bound (`<$0.01`); the exact figure
 * is `formatExact`. All functions here are pure.
 */

const USD = 'USD';

/** Standing wording for an uncapped key/meter: one string everywhere. */
export const NO_SPEND_CAP_LABEL = 'No spend cap';

/**
 * Clamp to +/-MAX_VALUE (preserving NaN) so summing huge finite values
 * stays renderable instead of overflowing to Infinity (dashed).
 */
export function saturate(value: number): number {
  return Number.isNaN(value)
    ? value
    : Math.min(Number.MAX_VALUE, Math.max(-Number.MAX_VALUE, value));
}

/** `saturate(a + b)` — see {@link saturate}. */
export function saturatedAdd(a: number, b: number): number {
  return saturate(a + b);
}

/** Cached grouped formatters keyed by min:max digits (bounded key set). */
const formatterCache = new Map<string, Intl.NumberFormat>();
function grouped(value: number, min: number, max: number): string {
  const k = `${min}:${max}`;
  let f = formatterCache.get(k);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { minimumFractionDigits: min, maximumFractionDigits: max });
    formatterCache.set(k, f);
  }
  return f.format(value);
}

/**
 * Sanitize caller `decimals`: non-finite -> `fallback`; finite ->
 * trunc/clamp to 0..max. (NaN would otherwise throw/propagate.)
 */
function sanitiseDecimals(
  decimals: number | undefined,
  fallback: number | undefined,
  max: number
): number | undefined {
  if (decimals === undefined || !Number.isFinite(decimals)) return fallback;
  return Math.min(max, Math.max(0, Math.trunc(decimals)));
}

/** `1.00000` → `1`, `0.6375000000` → `0.6375`. Integer text is left alone. */
function trimTrailingZeros(text: string): string {
  if (!text.includes('.')) return text;
  return text.replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Exponential with 6-significant-figure mantissa, zeros trimmed.
 * `keepPointZero` leaves `1.0e-13` instead of `1e-13`.
 */
function trimmedExponential(abs: number, keepPointZero: boolean): string {
  const [mantissa, exponent] = abs.toExponential(5).split('e');
  let trimmed = (mantissa ?? '').replace(/0+$/, '');
  if (trimmed.endsWith('.')) trimmed = keepPointZero ? `${trimmed}0` : trimmed.slice(0, -1);
  return exponent === undefined ? trimmed : `${trimmed}e${exponent}`;
}

export interface MoneyOptions {
  /** Compact at/above $1K (`$1.23K`); on by default. `false` -> grouped. */
  compact?: boolean;
  /** Drop the `$`. */
  bare?: boolean;
  /** Force a fixed number of decimals, overriding the adaptive bands. */
  decimals?: number;
  /** Append ` USD`. */
  withUnit?: boolean;
}

/** Format a USD amount (bands above). `withUnit` applies on every path. */
export function formatMoney(value: number | null | undefined, options: MoneyOptions = {}): string {
  const { compact = true, bare = false, decimals, withUnit = false } = options;
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';

  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const symbol = bare ? '' : '$';
  const unit = withUnit ? ` ${USD}` : '';

  // Past 1e21, grouped/fixed forms expand to hundreds of digits; go exponential.
  if (abs >= 1e21) return `${sign}${symbol}${trimmedExponential(abs, false)}${unit}`;

  const places = sanitiseDecimals(decimals, undefined, 10);
  if (places !== undefined) {
    return `${sign}${symbol}${grouped(abs, places, places)}${unit}`;
  }

  // Sub-cent bound (signed): $0.00 would read as free for a real spend.
  if (abs > 0 && abs < 0.01) return `${value < 0 ? '-' : ''}<${symbol}0.01${unit}`;

  if (compact && abs >= 1000) {
    return `${sign}${symbol}${compactNumber(abs)}${unit}`;
  }
  // Promote on rounded magnitude: 999.995 -> $1K, not $1,000.00.
  if (compact && Math.round(abs * 100) / 100 >= 1000) {
    return `${sign}${symbol}${compactNumber(Math.round(abs * 100) / 100)}${unit}`;
  }

  // 2dp at/above $1 (decided on rounded magnitude), 4dp below it.
  const fractionDigits = abs === 0 || abs >= 1 || Math.round(abs * 10000) / 10000 >= 1 ? 2 : 4;
  return `${sign}${symbol}${grouped(abs, fractionDigits, fractionDigits)}${unit}`;
}

/**
 * Exact figure behind the ellipsis affordance: 6 significant figures
 * below a cent (exponential below 5e-13), non-compact at/above $1K.
 * Above a cent it shares `formatMoney` bands so they never disagree.
 */
export function formatExact(value: number | null | undefined, options: MoneyOptions = {}): string {
  const { bare = false, withUnit = false } = options;
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';

  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const symbol = bare ? '' : '$';
  const unit = withUnit ? ` ${USD}` : '';

  if (abs > 0 && abs < 0.01) {
    if (abs < 5e-13) return `${sign}${symbol}${trimmedExponential(abs, true)}${unit}`;
    // 6 sig. figures: ceil(-log10(abs)) + 5 places.
    const digits = Math.min(20, Math.ceil(-Math.log10(abs)) + 5);
    const text = trimTrailingZeros(abs.toFixed(digits));
    return `${sign}${symbol}${text}${unit}`;
  }

  // Non-compact unless caller forced `decimals` precision.
  return formatMoney(value, {
    ...options,
    compact: options.decimals !== undefined ? options.compact : false,
  });
}

/**
 * Per-1M-token rate: trim zeros, group at thousands, no compaction
 * (`$1,250`). Non-finite -> dash.
 */
export function formatPricePer1M(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs === 0) return '$0';
  // Huge finite price: exponential, not a 309-digit grouped integer.
  if (abs >= 1e21) return `${sign}$${trimmedExponential(abs, false)}`;
  const text = grouped(abs, 0, 10);
  // Positive rate below 1e-10 would round to a false $0 at 10dp.
  if (text.replace(/,/g, '') === '0') return `${sign}$${trimmedExponential(abs, false)}`;
  return `${sign}$${text}`;
}

/**
 * `1.23K`/`3.46M`: 3 sig. figures below 100 in-unit, none at/above it.
 * Past the T band (>=1e15) or a rounding carry into 1000T: exponential.
 */
const COMPACT_UNITS: readonly (readonly [number, string])[] = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
];

/** Round to 2dp below 100 in-unit, else 0dp; Number() drops padding zeros. */
function scaledRounded(scaled: number): number {
  return Number(scaled.toFixed(Math.abs(scaled) < 100 ? 2 : 0));
}

export function compactNumber(value: number): string {
  // Non-finite -> dash, never the literal text "NaN".
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs < 1000) return String(value);
  // >=1e15 has no unit left to promote to (`1000000T`); go exponential.
  if (abs >= 1e15) return `${value < 0 ? '-' : ''}${trimmedExponential(abs, false)}`;
  for (let index = 0; index < COMPACT_UNITS.length; index += 1) {
    const [threshold, suffix] = COMPACT_UNITS[index]!;
    if (abs >= threshold) {
      const scaled = value / threshold;
      const rounded = scaledRounded(scaled);
      // Rounding carry (999,999 -> 1000.00K): promote one unit up
      // (or exponential at the T band, handled below).
      const larger = COMPACT_UNITS[index - 1];
      if (Math.abs(rounded) >= 1000 && larger) {
        const promoted = value / larger[0];
        return `${scaledRounded(promoted)}${larger[1]}`;
      }
      if (Math.abs(rounded) >= 1000) {
        return `${value < 0 ? '-' : ''}${trimmedExponential(abs, false)}`;
      }
      return `${rounded}${suffix}`;
    }
  }
  return String(value);
}

/** `1,234,567` with grouping. */
export function formatInteger(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  // >=1e21: exponential instead of a 309-digit grouped integer.
  if (Math.abs(value) >= 1e21) {
    return `${value < 0 ? '-' : ''}${trimmedExponential(Math.abs(value), false)}`;
  }
  const rounded = Math.round(value);
  return grouped(rounded === 0 ? 0 : rounded, 0, 0);
}

/**
 * Token count: exact below 1K, compact (3 sig. figures) at/above it.
 * Pass `compact: false` for the exact integer.
 */
export function formatTokens(value: number | null | undefined, compact = true): string {
  // Note: 9999 and 10000 both render `10K` (accepted 3-sig-fig rounding).
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  // Decide on rounded value: 999.6 -> `1K`, not `1,000`.
  const rounded = Math.round(value);
  if (compact && Math.abs(rounded) >= 1000) return compactNumber(rounded);
  return formatInteger(value);
}

/**
 * Ratio as percent (`0.0042` -> `0.42%`). Explicit `decimals`
 * (sanitized 0..4) owns bound/precision; adaptive path bounds only
 * what would render as flat `0.0%`. Past 999% -> compact. Signed bounds.
 */
export function formatPercent(
  ratio: number | null | undefined,
  options: { decimals?: number; withSign?: boolean } = {}
): string {
  const { withSign = false } = options;
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';

  const pct = ratio * 100;
  // Scaling by 100 can overflow a finite ratio; dash, never a dash-percent.
  if (!Number.isFinite(pct)) return '—';
  // "+" only when positive (a negative already carries "-").
  const sign = withSign && pct > 0 ? '+' : '';
  const signed = pct < 0 ? '-' : sign;
  const abs = Math.abs(pct);

  // Explicit `decimals` owns the bound at its own resolution; the
  // adaptive bound below fires only on the adaptive path.
  const places = sanitiseDecimals(options.decimals, undefined, 4);
  if (places !== undefined) {
    const resolution = 1 / 10 ** places;
    // A real share rounding to "0%" at this precision gets a signed bound.
    if (abs > 0 && abs < resolution) return `${signed}<${resolution}%`;
    return `${signed}${grouped(abs, places, places)}%`;
  }
  // Adaptive bound: only values that would render as flat "0.0%".
  if (abs > 0 && abs < 0.01) return `${signed}<0.01%`;
  if (abs === 0) return `${sign}0%`;
  // Rounded seam: [0.995,1)% promotes to the 1dp band ("1.0%").
  if (abs < 1 && Math.round(abs * 100) / 100 < 1) return `${sign}${pct.toFixed(2)}%`;
  if (abs < 100) {
    // Rounded seam: 99.96% at 1dp is "100.0%"; promote to 0dp "100%".
    if (Math.round(abs * 10) / 10 >= 100) {
      return `${signed}${grouped(100, 0, 0)}%`;
    }
    return `${sign}${pct.toFixed(1)}%`;
  }
  // Past 999% (rounded) compact: 999.6% -> `1K%`, not `1000%`.
  const roundedAbs = Math.round(abs);
  if (roundedAbs > 999) {
    return `${signed}${compactNumber(roundedAbs)}%`;
  }
  // grouped(abs) is unsigned; keep the explicit "-".
  return `${signed}${grouped(abs, 0, 0)}%`;
}

/**
 * Ratio already 0..100, with `%` appended here (callers must not add one).
 * Bound resolution derives from `decimals` (default 1, sanitized 0..4).
 */
export function formatPercentValue(pct: number | null | undefined, decimals = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  // Sanitize to 0..4, defaulting to 1dp for non-finite requests.
  const places = sanitiseDecimals(decimals, 1, 4) ?? 1;
  // Bound at requested resolution, signed (an unsigned bound on a
  // negative delta states the opposite of what happened).
  const resolution = 1 / 10 ** places;
  if (pct !== 0 && Math.abs(pct) < resolution) return `${pct < 0 ? '-' : ''}<${resolution}%`;
  return `${pct.toFixed(places)}%`;
}

/**
 * Chart axis tick. Money delegates to `formatMoneyAxis` with a domain;
 * without one, sub-cent ticks use the `<$0.01` bound.
 */
export function formatTickValue(
  value: number,
  kind: 'money' | 'count' = 'count',
  domainMax?: number
): string {
  if (!Number.isFinite(value)) return '—';
  if (kind === 'money') {
    // No domain: single-value bound; with one, scale-aware (below).
    if (domainMax !== undefined) return formatMoneyAxis(value, domainMax);
    const abs = Math.abs(value);
    if (abs === 0) return '$0';
    if (abs < 0.01) return `${value < 0 ? '-' : ''}<$0.01`;
    return formatMoney(value, { compact: true });
  }
  if (value === 0) return '0';
  return compactNumber(value);
}

/**
 * Decimal places a money axis over [0, domain] needs (guard digit past
 * the ~4-steps-per-domain step) so neighbouring ticks never collide.
 */
function moneyPlaces(domain: number): number {
  const step = domain / 4;
  if (step >= 10) return 0;
  if (step >= 1) return 1;
  return Math.ceil(-Math.log10(step)) + 1;
}

/**
 * Money axis tick that never repeats: `$0`, compact at/above $1K, else
 * decimals its domain needs. `domainMax` is the axis max (omit -> this
 * tick's magnitude). Exponential when fixed notation needs >12 places.
 */
export function formatMoneyAxis(value: number | null | undefined, domainMax?: number): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs === 0) return '$0';
  if (abs >= 1000) return `${sign}$${compactNumber(abs)}`;
  const domain =
    domainMax !== undefined && Number.isFinite(domainMax) && Math.abs(domainMax) > 0
      ? Math.abs(domainMax)
      : abs;
  // Past 12 places fixed notation clamps into duplicate labels; switch
  // the whole domain to exponential instead.
  const uncappedPlaces = moneyPlaces(domain);
  if (uncappedPlaces > 12) return `${sign}$${trimmedExponential(abs, false)}`;
  const places = Math.min(12, uncappedPlaces);
  const text = grouped(abs, 0, places);
  // A tick too small for its domain's places would round to a false $0.
  if (text.replace(/,/g, '') === '0') return `${sign}$${trimmedExponential(abs, false)}`;
  return `${sign}$${text}`;
}

/**
 * Duration axis tick (`250ms`, `1.2s`, `2m`, `1h`) — never `1K`.
 * Sub-second keeps 2dp trimmed so fractional steps stay distinct and
 * 0.4ms is not `0ms`; rounding to 1000ms falls through to seconds.
 * Unit seams promote on the rounded-to-1dp value.
 */
export function formatDurationAxis(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const sign = ms < 0 ? '-' : '';
  const absMs = Math.abs(ms);
  if (absMs < 1000) {
    const twoDp = absMs.toFixed(2);
    if (Number(twoDp) < 1000) return `${sign}${trimTrailingZeros(twoDp)}ms`;
    // Rounds to 1000ms at 2dp: fall through to seconds branch (1s).
  }
  const roundedMs = Math.round(absMs);
  // Round to display precision first, then promote (else "60s"/"60m").
  const round1 = (n: number): number => Math.round(n * 10) / 10;
  const seconds = roundedMs / 1000;
  const roundedSeconds = round1(seconds);
  if (roundedSeconds < 60) return `${sign}${trimTrailingZeros(roundedSeconds.toFixed(1))}s`;
  const minutes = seconds / 60;
  const roundedMinutes = round1(minutes);
  if (roundedMinutes < 60) return `${sign}${trimTrailingZeros(roundedMinutes.toFixed(1))}m`;
  // Past 1e15ms even hours are unwieldy; name ms exponentially.
  if (roundedMs >= 1e15) return `${sign}${trimmedExponential(roundedMs, false)}ms`;
  return `${sign}${trimTrailingZeros(round1(minutes / 60).toFixed(1))}h`;
}

/** `1.2 s`, `840 ms`, `2 m 05 s`. Latency is stored in milliseconds. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const sign = ms < 0 ? '-' : '';
  const absMs = Math.abs(ms);
  // Positive sub-half-ms must not round to false "0 ms" (zero stays "0 ms").
  if (absMs > 0 && absMs < 0.5) return `${sign}<1 ms`;
  // >=1e15ms would strand an exponent in the hours figure; go exponential.
  if (absMs >= 1e15) return `${sign}${trimmedExponential(absMs, false)} ms`;
  const roundedMs = Math.round(absMs);
  if (roundedMs < 1000) return `${sign}${roundedMs} ms`;
  const totalSeconds = Math.round(absMs / 1000);
  if (totalSeconds < 60) {
    // Trimmed: 999.5ms -> "1 s", matching formatDurationAxis.
    return totalSeconds < 10 && absMs % 1000 !== 0
      ? `${sign}${trimTrailingZeros((absMs / 1000).toFixed(1))} s`
      : `${sign}${totalSeconds} s`;
  }
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${sign}${minutes} m ${String(seconds).padStart(2, '0')} s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return `${sign}${hours} h ${String(minutes).padStart(2, '0')} m`;
}

/**
 * Rate with unit (`42.5 tok/s`). Non-zero never renders as `0.0`;
 * >=1e15 -> trimmed exponential.
 */
export function formatRate(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.05) return `${value < 0 ? '-' : ''}<0.1 ${unit}`;
  // Past 1e15 a fixed rendering is a long digit string; go exponential.
  if (abs >= 1e15) return `${value < 0 ? '-' : ''}${trimmedExponential(abs, false)} ${unit}`;
  // Precision on rounded magnitude: 9.96 -> "10", not "10.0".
  const places = Math.round(abs * 10) / 10 >= 10 ? 0 : 1;
  return `${value.toFixed(places)} ${unit}`;
}

/**
 * Standing wording for a stored cap that cannot be a real cap.
 * Negative caps render this instead of a functioning-looking `-$5.00`.
 */
export const CAP_UNAVAILABLE_LABEL = 'Cap unavailable';

/**
 * Cap as label: null/0 -> `NO_SPEND_CAP_LABEL` (0 is how a cleared cap
 * arrives; writes require >0), negative (invalid stored data) ->
 * `CAP_UNAVAILABLE_LABEL`, otherwise `formatMoney`.
 */
export function formatCap(limitUsd: number | null | undefined): string {
  if (limitUsd === null || limitUsd === undefined) return NO_SPEND_CAP_LABEL;
  // 0 is a cleared cap; a negative stored cap is invalid data.
  if (limitUsd <= 0) return limitUsd === 0 ? NO_SPEND_CAP_LABEL : CAP_UNAVAILABLE_LABEL;
  return formatMoney(limitUsd);
}

/**
 * Stored amount as plain-decimal editable text: expand exponent forms
 * (`1e-7`, `1e+21`) that `parseAmountInput` refuses. Non-finite returns
 * verbatim (`String(value)`) so the parser rejects it visibly.
 */
export function decimalSeed(value: number): string {
  const raw = String(value);
  if (!/[eE]/.test(raw) || !Number.isFinite(value)) return raw;
  const [mantissaPart, exponentPart] = raw.split(/[eE]/);
  const exponent = Number.parseInt(exponentPart ?? '0', 10);
  const negative = mantissaPart?.startsWith('-') ?? false;
  const mantissa = (mantissaPart ?? '').replace('-', '');
  const [intPart, fracPart = ''] = mantissa.split('.');
  const digits = `${intPart ?? ''}${fracPart}`;
  const point = (intPart?.length ?? 0) + exponent;
  let expanded: string;
  if (point <= 0) expanded = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) expanded = `${digits}${'0'.repeat(point - digits.length)}`;
  else expanded = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${expanded}` : expanded;
}

/**
 * Parse a typed cap amount. Tolerates `$`/spaces/grouping and both
 * decimal conventions: `1,234.50` (commas=thousands), `25,50` (lone
 * comma, 1-2 digits = decimal comma), `1.234,50` (dots=thousands),
 * `1,234` (3 digits = thousands). Ambiguous shapes refuse (`null`),
 * never guessed — misreading `25,50` would mint a 100x cap.
 * Empty -> null ("no cap entered", never zero).
 */
export function parseAmountInput(raw: string): number | null {
  // Reject chars outside [0-9.,\s$] on raw input first: stripping
  // first would turn "1e3" into a valid-looking 13.
  if (!/^[0-9.,\s$]*$/.test(raw)) return null;
  const text = raw.trim().replace(/\$/g, '').replace(/\s+/g, '');
  if (text === '') return null;

  const hasComma = text.includes(',');
  const hasDot = text.includes('.');
  let normalized: string;
  if (!hasComma) {
    normalized = text;
  } else if (hasDot && text.lastIndexOf('.') > text.lastIndexOf(',')) {
    // en-US: dot is decimal; commas before it must be strict thousands.
    const dotAt = text.lastIndexOf('.');
    const intPart = text.slice(0, dotAt);
    const fracPart = text.slice(dotAt + 1);
    const intOk = intPart === '' || /^\d+$/.test(intPart) || /^\d{1,3}(,\d{3})*$/.test(intPart);
    if (!intOk || !/^\d*$/.test(fracPart)) return null;
    normalized = `${intPart.replace(/,/g, '')}.${fracPart}`;
  } else if (hasDot) {
    // EU: trailing comma is decimal (1-2 digits); dots are strict thousands.
    const commaAt = text.lastIndexOf(',');
    const intPart = text.slice(0, commaAt);
    const fracPart = text.slice(commaAt + 1);
    const intOk = /^\d+$/.test(intPart) || /^\d{1,3}(\.\d{3})+$/.test(intPart);
    if (!intOk || !/^\d{1,2}$/.test(fracPart)) return null;
    normalized = `${intPart.replace(/\./g, '')}.${fracPart}`;
  } else {
    // Commas only: lone comma + 1-2 digits = decimal comma; exactly 3
    // in strict group shape = thousands; multiple commas = thousands only.
    const parts = text.split(',');
    if (parts.length === 2) {
      const [intPart, fracPart] = parts;
      if (intPart !== undefined && /^\d*$/.test(intPart) && /^\d{1,2}$/.test(fracPart ?? '')) {
        normalized = `${intPart}.${fracPart}`;
      } else if (/^\d{1,3},\d{3}$/.test(text)) {
        normalized = text.replace(',', '');
      } else {
        return null;
      }
    } else {
      if (!/^\d{1,3}(,\d{3})+$/.test(text)) return null;
      normalized = text.replace(/,/g, '');
    }
  }

  if (normalized === '' || normalized === '.' || !/^\d*\.?\d*$/.test(normalized)) return null;
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}
