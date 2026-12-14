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

/**
 * The one standing wording for an uncapped key/meter. Every statement
 * context (chip, meter caption/value, announcement) uses this string so the
 * same state never arrives as "Uncapped" / "No limit" / "no ceiling" in
 * adjacent lines. Short filter labels are the only place a shorter word
 * may stand, and only where space demands it.
 *
 * This is the canonical definition: `components/keys/keyForm` and
 * `components/ui/Display` both import it (keyForm also surfaces it as its
 * `UNCAPPED_TERM` alias for existing importers) rather than each keeping a
 * literal copy that can drift. It lives beside the other cap wording
 * (`formatCap`) because it is cap copy, not key-form state.
 */
export const NO_SPEND_CAP_LABEL = 'No spend cap';

/**
 * Saturating accumulation: clamp to `±Number.MAX_VALUE`, preserving `NaN`.
 * Individual huge-but-finite reported values render fine (the formatters
 * switch to exponential notation), but an unchecked sum of two `1e308` rows
 * overflows to `Infinity`, which every formatter dashes — reading as "not
 * reported" for a value that very much was. Clamping each accumulation
 * keeps the magnitude renderable instead of erasing it.
 *
 * The single owner lives here, beside the formatters that consume the
 * results: `lib/format/dates` and the chart components can import it
 * without reaching into `lib/analytics/series` (which itself imports
 * `dates.ts` — an import back would be a cycle), and `series`/`summary`
 * keep their local mirror rather than re-deriving a second clamp rule.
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

/** Lazy cache of grouped formatters keyed by `min:max` fraction digits. Constructing an Intl.NumberFormat per call is the expensive part on hot list-row paths; the key set is bounded (fixed 0..10, percent 0..4, axis 0..12, plus (0,10)). */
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
 * A caller-supplied `decimals` that is safe to hand to `toFixed` /
 * `toLocaleString`. Both throw a `RangeError` on a non-finite or out-of-range
 * value (`decimals: Number.NaN` used to crash `formatMoney` outright), and
 * `Math.max(0, Math.trunc(Number.NaN))` is `NaN`, so the trunc/clamp has to
 * be guarded by a finite check first. A non-finite request degrades to
 * `fallback` (the adaptive bands, or the function's own default) rather than
 * silently becoming 0 dp; a finite one is truncated and clamped to
 * `0..max`.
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
 * Exponential form with a 6-significant-figure mantissa and the padding
 * zeros trimmed (`4.90000e-13` → `4.9e-13`). Below `5e-13` a fixed decimal
 * rendering would need more places than `toFixed` can name, so an exponent
 * is the only honest form left. `keepPointZero` leaves `1.0e-13` rather
 * than `1e-13` (the form `formatExact` has always produced there).
 */
function trimmedExponential(abs: number, keepPointZero: boolean): string {
  const [mantissa, exponent] = abs.toExponential(5).split('e');
  // Not `trimTrailingZeros`: stripping the zeros off `1.00000` leaves the
  // bare point `1.`, which is the branch `keepPointZero` exists to handle.
  let trimmed = (mantissa ?? '').replace(/0+$/, '');
  if (trimmed.endsWith('.')) trimmed = keepPointZero ? `${trimmed}0` : trimmed.slice(0, -1);
  return exponent === undefined ? trimmed : `${trimmed}e${exponent}`;
}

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

  // Sanitised first: a NaN/Infinity `decimals` degraded here used to throw
  // a RangeError out of `toLocaleString`; now it falls back to the adaptive
  // bands below. The cap (10) is above the 6 dp form fields legitimately ask
  // for (`formatMoney(0.0042, {decimals: 6})`) and below anything that throws.
  // A finite huge magnitude (the finite-only money fields admit 1e308) would
  // otherwise expand to a hundreds-of-digits grouped string on the
  // fixed-decimals and non-compact paths — the exact failure the
  // `formatPricePer1M` guard below exists for, in a tile instead of a fact
  // slot. Name the magnitude exponentially instead, at the same 1e21 seam.
  // (The default compact path needs no guard of its own here: it delegates
  // to `compactNumber`, which leaves the T band at 1e15.)
  if (abs >= 1e21) return `${sign}${symbol}${trimmedExponential(abs, false)}${unit}`;

  const places = sanitiseDecimals(decimals, undefined, 10);
  if (places !== undefined) {
    return `${sign}${symbol}${grouped(abs, places, places)}${unit}`;
  }

  // A bound, not an amount: `$0.00` for a spend that happened reads as "free",
  // and no number of decimals between "false zero" and "a full column of
  // trailing zeros" is honest for a value this small. The sign is kept in
  // front of it, mirroring `formatPercent`'s bound: an unsigned bound turns a
  // negative adjustment (a credit of -$0.0042) into what reads as a tiny
  // positive spend. `formatExact` is where the signed figure lives in full.
  // The unit rides along here too: this was the one branch that dropped it,
  // so a sub-cent figure asked to name its currency came back unitless.
  if (abs > 0 && abs < 0.01) return `${value < 0 ? '-' : ''}<${symbol}0.01${unit}`;

  if (compact && abs >= 1000) {
    return `${sign}${symbol}${compactNumber(abs)}${unit}`;
  }
  // Rounded-magnitude seam: 999.995 rounds to $1,000.00 at 2 dp, wider and
  // differently formatted from the $1K one cent higher. Promote on the
  // *rounded* value — and hand compactNumber that rounded value, since
  // compactNumber(999.995) under 1000 renders the raw input ('$999.995').
  if (compact && Math.round(abs * 100) / 100 >= 1000) {
    return `${sign}${symbol}${compactNumber(Math.round(abs * 100) / 100)}${unit}`;
  }

  // Zero is not a sub-cent value; it is zero. Four places up to a dollar
  // because that is where LLM pricing lives; two above it. Decide on the
  // *rounded* magnitude: [0.99995, 1) at 4 dp is "$1.0000" beside the "$1.00"
  // one cent higher — a different precision for the same displayed dollar.
  const fractionDigits = abs === 0 || abs >= 1 || Math.round(abs * 10000) / 10000 >= 1 ? 2 : 4;
  return `${sign}${symbol}${grouped(abs, fractionDigits, fractionDigits)}${unit}`;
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
 *   - Six significant figures, with the padding zeros dropped —
 *     `ceil(-log10(x)) + 5` decimal places. The previous `+ 1` kept only ~2
 *     significant digits: `0.00123` rendered `$0.0012` and `0.009999` rendered
 *     `$0.01`, crossing the cent bound this function exists to stay under.
 *     Trailing-zero stripping keeps the familiar values (`0.0042`) unchanged.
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
    if (abs < 5e-13) return `${sign}${symbol}${trimmedExponential(abs, true)}${unit}`;
    // Six significant figures: the first significant digit sits at place
    // `ceil(-log10(abs))`, so five more places name six digits in all. The
    // cap keeps `toFixed` inside its range for the smallest fixed values.
    const digits = Math.min(20, Math.ceil(-Math.log10(abs)) + 5);
    const text = trimTrailingZeros(abs.toFixed(digits));
    return `${sign}${symbol}${text}${unit}`;
  }

  // Above a cent the exact figure must be genuinely non-compact: delegating
  // with the caller's options would still compact >= $1,000 to `$12.35K`,
  // which is a rounded display, not the exact figure this function promises.
  // An explicit `decimals` still wins (it forces the non-compact branch in
  // formatMoney anyway).
  return formatMoney(value, {
    ...options,
    compact: options.decimals !== undefined ? options.compact : false,
  });
}

/**
 * A per-1M-token list price with the trailing zeros trimmed: `$0.06`, `$3`,
 * `$0.6375`.
 *
 * `formatMoney`'s bands are for account spend (`<$0.01` bounds, 4 dp under a
 * dollar, 2 dp above), which makes a pricing card read as raw floats —
 * `$0.0600 / $0.2400` beside `$3.00` beside `$0.6375` on adjacent lines. A
 * list *rate* has one precision rule instead: show the digits the rate
 * actually carries, up to 10 decimal places, with grouping at thousands and
 * no compaction (`$1,250`, not `$1.25K` — a rate column is compared digit by
 * digit). `null`/non-finite is `—`, never a confident `$0`.
 */
export function formatPricePer1M(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs === 0) return '$0';
  // A finite huge price (the finite-only price field admits 1e308) would
  // otherwise expand to a 309-digit grouped integer in a fact slot, beside
  // prompt/completion prices of the same magnitude that decline to "Not
  // priced" via their own guard. Name the magnitude exponentially instead,
  // as the tiny branch below does.
  if (abs >= 1e21) return `${sign}$${trimmedExponential(abs, false)}`;
  const text = grouped(abs, 0, 10);
  // A positive rate below 1e-10 would round to a false "$0" at 10 dp; name
  // its magnitude exponentially instead, as `formatExact` does.
  if (text.replace(/,/g, '') === '0') return `${sign}$${trimmedExponential(abs, false)}`;
  return `${sign}$${text}`;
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
/**
 * Compact suffix thresholds, largest first. Module-level rather than built
 * per call: `compactNumber` runs on chart axes and list rows, and allocating
 * this table on every invocation is pure churn for a constant.
 */
const COMPACT_UNITS: readonly (readonly [number, string])[] = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
];

export function compactNumber(value: number): string {
  // A non-finite value used to fall through every branch to `String(value)`,
  // putting the literal text "NaN" on a chart axis. Unavailable is a dash,
  // like every sibling formatter.
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs < 1000) return String(value);
  // At the top unit there is nowhere left to promote to: 1e15 scales to
  // `1000T`, 1e18 to `1000000T`, 1e21 to `1000000000T` — a suffix nobody
  // reads, overflowing the hero/tile this formatter exists to protect. Name
  // the magnitude exponentially instead (the `formatPricePer1M` precedent),
  // from 1e15 up rather than waiting for JS's own exponent switch past
  // ~1e24, so the whole 1e15–1e21 band is covered.
  if (abs >= 1e15) return `${value < 0 ? '-' : ''}${trimmedExponential(abs, false)}`;
  for (let index = 0; index < COMPACT_UNITS.length; index += 1) {
    const [threshold, suffix] = COMPACT_UNITS[index]!;
    if (abs >= threshold) {
      const scaled = value / threshold;
      // `Number(...)` after the rounding is what drops the padding zeros: it is
      // what turns 1.28's "1.28" and 1.00's "1.00" into the widths the spec
      // asks for without a second, differently-implemented trim.
      const digits = Math.abs(scaled) < 100 ? 2 : 0;
      const rounded = Number(scaled.toFixed(digits));
      // Rounding can carry into the next unit: 999,999 scales to 1000.00K, and
      // "1000K" is both wider than the figure it replaces and a unit nobody
      // reads. One promotion step fixes the whole family (999.999M, 999.999B).
      // At the largest unit there is no promotion left, so a rounded carry
      // (999,999,999,999,999 → "1000T") goes exponential with the 1e15 band
      // above rather than printing the unpromotable thousand.
      const larger = COMPACT_UNITS[index - 1];
      if (Math.abs(rounded) >= 1000 && larger) {
        const promoted = value / larger[0];
        const promotedDigits = Math.abs(promoted) < 100 ? 2 : 0;
        return `${Number(promoted.toFixed(promotedDigits))}${larger[1]}`;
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
  // Same huge-magnitude seam as `formatMoney`/`formatPricePer1M`: a grouped
  // 309-digit integer names nothing in a stat slot that the exponent does
  // not, at a readable width. (`formatTokens(…, false)` reaches this path.)
  if (Math.abs(value) >= 1e21) {
    return `${value < 0 ? '-' : ''}${trimmedExponential(Math.abs(value), false)}`;
  }
  const rounded = Math.round(value);
  return grouped(rounded === 0 ? 0 : rounded, 0, 0);
}

/**
 * Token counts at one precision everywhere: exact below 1,000, compact
 * (3 significant figures via `compactNumber`) at and above it.
 *
 * The old 10k threshold mixed precisions line-to-line — `9,999` exact beside
 * `12.5K` compact beside `5.11B` — so the same quantity read as exact in one
 * tile and approximated in the next. Pass `compact: false` where the exact
 * integer is the point (a generation's per-field token counts).
 */
export function formatTokens(value: number | null | undefined, compact = true): string {
  // Note: at 3 significant figures, 9999 and 10000 both render `10K`. This
  // collision is accepted 3-significant-figure rounding (see numbers.test.ts);
  // pass `compact:false` where an exact figure <10k is the point.
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  // Decide exact-vs-compact on the *rounded* value: 999.6 rounds to the
  // integer 1,000, so it belongs in the compact band beside 1000 ('1K'),
  // not exact-formatted as '1,000' the large side of its own seam.
  const rounded = Math.round(value);
  if (compact && Math.abs(rounded) >= 1000) return compactNumber(rounded);
  return formatInteger(value);
}

/**
 * `0.42%`, `1.2%`, `12%`, `9.29K%`, `—`. Guarded against a zero denominator.
 *
 * Magnitudes past 999% compact (`9294%` → `9.29K%`): a raw five-digit percent
 * has no grouping (`41937%` beside a grouped `34,288`), breaks the tile it
 * sits in, and — off a tiny previous base — says nothing a percent can say.
 * Callers that need to suppress that case outright should use
 * `boundedDelta` from `lib/analytics/series`; when a percent is shown, this
 * is how it is shown. An explicit `decimals` request is honoured exactly
 * instead, with thousands grouping (`1,234.50%`): compacting would discard
 * the precision the caller asked for. `decimals` is sanitised (finite,
 * truncated, clamped to 0..4); a non-finite request falls back to the
 * adaptive bands rather than throwing or silently rendering 0 dp.
 */
export function formatPercent(
  ratio: number | null | undefined,
  options: { decimals?: number; withSign?: boolean } = {}
): string {
  const { withSign = false } = options;
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';

  const pct = ratio * 100;
  // A finite ratio can still overflow to Infinity when scaled (`1e308 * 100`);
  // without this the compact branch would render the dash as `—%`.
  if (!Number.isFinite(pct)) return '—';
  // `+` only for a positive: a negative already carries its own `-` through
  // `toFixed`, so prefixing one would produce `+-12.0%`.
  const sign = withSign && pct > 0 ? '+' : '';
  const abs = Math.abs(pct);

  // The caller's requested precision is resolved *first*, below: an explicit
  // `decimals` owns the bound (at that precision's resolution), and the
  // adaptive `<0.01%` bound only fires on the adaptive path. Checking the
  // fixed 0.01 bound before the decimals branch pre-empted it — a caller
  // asking for 4 dp on a 0.005% share got `<0.01%`, and a 0 dp share list
  // mixed `<1%` (0.4%) with `<0.01%` (0.005%) in one column.
  const places = sanitiseDecimals(options.decimals, undefined, 4);
  if (places !== undefined) {
    const resolution = 10 ** -places;
    // A share that would round to a flat "0%" at the requested precision is
    // still a real share — 0.4 % of a spend breakdown is not nothing, and
    // printing "0%" next to a bar that has length states the opposite. The
    // bound sits at the *requested* resolution (`10^-places`) — the only
    // precision arithmetic in this call — with the direction kept in front.
    if (abs > 0 && abs < resolution) return `${pct < 0 ? '-' : sign}<${resolution}%`;
    const prefix = pct < 0 ? '-' : sign;
    return `${prefix}${grouped(abs, places, places)}%`;
  }
  // Adaptive path only: the bound is for values that would otherwise round to
  // a flat "0.0%". A real 0.01% must survive as 0.01%, not be flattened into
  // "<0.1%". The direction is kept in front of it, because a bound rendered
  // unsigned turns a 3% *drop* into what reads as a tiny positive.
  if (abs > 0 && abs < 0.01) return `${pct < 0 ? '-' : sign}<0.01%`;
  if (abs === 0) return `${sign}0%`;
  // Rounded-magnitude seam: [0.995, 1)% at 2 dp is "1.00%" beside the "1.0%"
  // one step higher. Decide on the rounded value and let the promoted
  // figure fall through to the 1 dp band below.
  if (abs < 1 && Math.round(abs * 100) / 100 < 1) return `${sign}${pct.toFixed(2)}%`;
  if (abs < 100) {
    // Rounded-magnitude seam: 99.96% at 1 dp is "100.0%", a different width
    // and precision from the "100%" one cent of percent higher. Decide on the
    // rounded value, and keep the negative sign the `toFixed` branch carried.
    if (Math.round(abs * 10) / 10 >= 100) {
      return `${pct < 0 ? '-' : sign}${grouped(100, 0, 0)}%`;
    }
    return `${sign}${pct.toFixed(1)}%`;
  }
  // Past 999% the compact answer takes over (`9294%` → `9.29K%`). The
  // rounded check matters at the seam: 999.6% would render "1000%" at 0 dp,
  // which is neither grouped nor compact — compacting the rounded magnitude
  // names it `1K%` instead, at the same precision this branch always used.
  const roundedAbs = Math.round(abs);
  if (roundedAbs > 999) {
    return `${pct < 0 ? '-' : sign}${compactNumber(roundedAbs)}%`;
  }
  // Same sign discipline as the compact branch above: `grouped(abs)` is
  // unsigned, so a −123% delta read as a 123% gain without the explicit `-`.
  return `${pct < 0 ? '-' : sign}${grouped(abs, 0, 0)}%`;
}

/**
 * A ratio already expressed 0..100.
 *
 * Unchanged apart from `decimals` sanitisation (below): the formatter owns
 * the `%` suffix, so callers must not add a literal `%` of their own —
 * `formatPercentValue(91.7)` is `"91.7%"`, and a caller that writes
 * `${formatPercentValue(x)}%` prints a double percent.
 */
export function formatPercentValue(pct: number | null | undefined, decimals = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  // `toFixed` throws a RangeError for a negative or >100 `decimals` and
  // treats NaN as 0; sanitise to the documented 0..4 window, defaulting to
  // this function's own 1 dp when the request is not a finite number.
  const places = sanitiseDecimals(decimals, 1, 4) ?? 1;
  // The bound is derived from the requested precision (`10^-places`), not a
  // fixed 0.1: a fixed bound ignored `decimals` entirely, so a 4 dp caller
  // was told `<0.1%` for a share it could have named exactly. Signed for the
  // same reason as `formatPercent`'s bound: an unsigned bound on a negative
  // delta states the opposite of what happened.
  const resolution = 10 ** -places;
  if (pct !== 0 && Math.abs(pct) < resolution) return `${pct < 0 ? '-' : ''}<${resolution}%`;
  return `${pct.toFixed(places)}%`;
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
export function formatTickValue(
  value: number,
  kind: 'money' | 'count' = 'count',
  domainMax?: number
): string {
  if (!Number.isFinite(value)) return '—';
  if (kind === 'money') {
    // With a domain to judge against, ticks are scale-aware and distinct
    // (see `formatMoneyAxis`). Without one, the legacy single-value bound
    // stands: one sub-cent figure read on its own is `<$0.01`, and
    // `formatExact` is where its exact digits live.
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
 * The uncapped decimal places a money axis over `[0, domain]` needs: one
 * guard digit past the place the (rough, four-to-a-domain) step occupies, so
 * neighbouring ticks can never round together. `formatMoneyAxis` is the
 * consumer: it must see the uncapped count to know when fixed notation can
 * name no more places at all (and switch to exponential) instead of
 * clamping into duplicate labels. The failure this prevents is a sub-cent
 * money domain: `niceTicks(0, 0.004)` steps by `0.001`, and a formatter
 * fixed at cents prints `<$0.01` four times beside four different
 * gridlines.
 */
function moneyPlaces(domain: number): number {
  const step = domain / 4;
  if (step >= 10) return 0;
  if (step >= 1) return 1;
  return Math.ceil(-Math.log10(step)) + 1;
}

/**
 * A money axis tick that never repeats itself down an axis.
 *
 * `0` is `$0`. At or above a thousand the compact form takes over (`$2.5K`).
 * Below that the tick is written with the decimals its domain needs
 * (`moneyPlaces(domainMax)`, trailing zeros trimmed), so a
 * sub-cent domain reads `$0.001 / $0.002 / $0.003 / $0.004` instead of four
 * identical `<$0.01` labels. The second argument is the axis **domain max**
 * (not a decimals count); omit it for a lone tick, and this tick's own
 * magnitude stands in as the domain. The `<$0.01` bound is deliberately
 * absent here — it is a single-value answer, and on an axis it is the
 * repetition bug above. Non-finite is `—`.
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
  // The *uncapped* places this domain needs: fixed notation clamps to 12,
  // and past that clamp two neighbouring ticks below ~1e-11 dollars round
  // (at 12 dp) up into the next tick's label — duplicates on the axis,
  // which is the failure this formatter exists to prevent. When the domain
  // needs more places than fixed notation can name, name the magnitude
  // exponentially for the whole domain instead of clamping into collisions.
  const uncappedPlaces = moneyPlaces(domain);
  if (uncappedPlaces > 12) return `${sign}$${trimmedExponential(abs, false)}`;
  const places = Math.min(12, uncappedPlaces);
  const text = grouped(abs, 0, places);
  // A tick too small for its domain's places would round to a false "$0";
  // with the guard digit in `moneyPlaces` this needs a domain vastly
  // wider than the tick, but name the magnitude rather than asserting zero.
  if (text.replace(/,/g, '') === '0') return `${sign}$${trimmedExponential(abs, false)}`;
  return `${sign}$${text}`;
}

/**
 * A duration axis tick: `250ms`, `1.2s`, `2s`, `1.5m`, `2h`.
 *
 * Latency axes must never go through `compactNumber`, which renders 1000 ms
 * as `1K` — a label that reads as a count on an axis whose unit is time.
 * Fractional milliseconds to two decimals under a second (trimmed: `250ms`,
 * `0.5ms`), one decimal of a second below a minute
 * (trimmed: `2s`, not `2.0s`), then minutes, then hours. Non-finite is `—`.
 *
 * The sub-second band keeps its fraction on purpose: rounding it to whole
 * milliseconds labelled a real 0.4 ms measurement `0ms` (conflating it with
 * exact zero) and collapsed fractional axis steps into duplicate labels
 * (`0ms|1ms|1ms|2ms|2ms`) — the duplicate-tick failure the money axis
 * guards against, left behind here when `formatDuration` gained its
 * `<1 ms` bound. Two decimals keep half-millisecond steps distinct while
 * trimming keeps whole milliseconds integer-shaped. A value whose 2 dp
 * rendering reaches 1000 falls through to the seconds branch below, so
 * `999.999ms` still prints `1s`, never `1000ms`.
 */
export function formatDurationAxis(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const sign = ms < 0 ? '-' : '';
  const absMs = Math.abs(ms);
  if (absMs < 1000) {
    const twoDp = absMs.toFixed(2);
    if (Number(twoDp) < 1000) return `${sign}${trimTrailingZeros(twoDp)}ms`;
    // Rounds up to 1000 at 2 dp: fall through so the seconds branch
    // prints `1s` (via the whole-ms rounding below) instead of `1000ms`.
  }
  const roundedMs = Math.round(absMs);
  // Round to display precision (1 decimal) *first*, then promote: checking
  // the unrounded value against 60 let 59,950ms print "60s" (and ~3,599,500ms
  // print "60m") while the next millisecond printed "1m"/"1h".
  const round1 = (n: number): number => Math.round(n * 10) / 10;
  const seconds = roundedMs / 1000;
  const roundedSeconds = round1(seconds);
  if (roundedSeconds < 60) return `${sign}${trimTrailingZeros(roundedSeconds.toFixed(1))}s`;
  const minutes = seconds / 60;
  const roundedMinutes = round1(minutes);
  if (roundedMinutes < 60) return `${sign}${trimTrailingZeros(roundedMinutes.toFixed(1))}m`;
  // Past display widths the hours figure itself switches to exponential
  // mid-label (`2.777…e+301h`) — name the magnitude in ms instead, as
  // `formatDuration` does on the same seam.
  if (roundedMs >= 1e15) return `${sign}${trimmedExponential(roundedMs, false)}ms`;
  return `${sign}${trimTrailingZeros(round1(minutes / 60).toFixed(1))}h`;
}

/** `1.2 s`, `840 ms`, `2 m 05 s`. Latency is stored in milliseconds. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const sign = ms < 0 ? '-' : '';
  const absMs = Math.abs(ms);
  // A positive sub-half-millisecond measurement must not round to a false
  // "0 ms" (the latency twin of `formatRate`'s bound): name the bound and
  // keep exact zero as "0 ms" below.
  if (absMs > 0 && absMs < 0.5) return `${sign}<1 ms`;
  // A finite huge latency (1e308 ms is admitted by the finite-only schemas)
  // would otherwise decompose into an exponent *inside* the figure —
  // `2.777…e+301 h 10 m`. Past 1e15 ms even the hours count is unwieldy, so
  // name the magnitude exponentially in the input unit instead.
  if (absMs >= 1e15) return `${sign}${trimmedExponential(absMs, false)} ms`;
  const roundedMs = Math.round(absMs);
  if (roundedMs < 1000) return `${sign}${roundedMs} ms`;
  const totalSeconds = Math.round(absMs / 1000);
  if (totalSeconds < 60) {
    // Trimmed: 999.5 ms rounds into this branch and `(0.9995).toFixed(1)` is
    // "1.0" — padding, not a measurement, and a different rendering of the
    // same second `formatDurationAxis` prints as `1s`.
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
 * A rate with a unit, e.g. `42.5 tok/s` or `12.0 tps`.
 *
 * Never renders a non-zero rate as `0.0`: a tenth of a second is a real
 * measurement, and a fixed `toFixed(1)` reports it as nothing happened.
 */
export function formatRate(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.05) return `${value < 0 ? '-' : ''}<0.1 ${unit}`;
  // Past 1e15 a fixed-decimal rendering is a sixteen-plus-digit string in a
  // tile (and past 1e21 `toFixed` switches to exponential by accident, with
  // the full mantissa). Name the magnitude exponentially, trimmed, on the
  // same seam `compactNumber` leaves the T band.
  if (abs >= 1e15) return `${value < 0 ? '-' : ''}${trimmedExponential(abs, false)} ${unit}`;
  // Decide precision on the *rounded* value: 9.96 at 1 dp is "10.0" beside
  // the "10" at exactly 10 — same figure, different precision across the seam.
  const places = Math.round(abs * 10) / 10 >= 10 ? 0 : 1;
  return `${value.toFixed(places)} ${unit}`;
}

/**
 * A spend cap, as a label.
 *
 * `0` renders as `NO_SPEND_CAP_LABEL` ("No spend cap"), and that is a
 * **defensive** reading rather than a claim about the write routes: `limit`
 * is documented as `number | null` with
 * `null` meaning unlimited `[credits-billing §limits]`, and every write route in
 * this client refuses `0` (`PUT limit_usd` requires `> 0`; a cap is cleared with
 * `DELETE`), so the app cannot itself produce a zero cap. A row that arrives
 * with one is therefore either a server-side default or a shape change, and
 * `$0.00` would assert the expensive thing — a cap that has been fully consumed
 * — about the one value that cannot mean it. `null` remains the documented
 * "no cap", and both render the same way.
 *
 * A **negative** cap is neither: it is invalid stored data, and rendering it
 * through `formatMoney` would present `-$5.00` as a functioning cap. It
 * renders as `CAP_UNAVAILABLE_LABEL` instead.
 */
/**
 * The standing wording for a stored cap that cannot be a real cap (below).
 * One string for every surface, exactly as `NO_SPEND_CAP_LABEL` is one
 * string for the uncapped state.
 */
export const CAP_UNAVAILABLE_LABEL = 'Cap unavailable';

export function formatCap(limitUsd: number | null | undefined): string {
  if (limitUsd === null || limitUsd === undefined) return NO_SPEND_CAP_LABEL;
  // One non-positive boundary, so no caller can render a negative amount:
  // `0` is a cleared cap (the no-cap label above), while a negative stored
  // cap is invalid data, not a functioning cap — `formatMoney(-5)` is
  // `-$5.00`, which reads as containment that does not exist. Say the cap
  // is unavailable instead of asserting the amount; the guardrail card
  // already pre-guarded this exact case with the same wording, and the
  // shared formatter now owns it so no surface (workspace budget rows and
  // `formatCapWithPeriod` included) can present a negative cap as real.
  if (limitUsd <= 0) return limitUsd === 0 ? NO_SPEND_CAP_LABEL : CAP_UNAVAILABLE_LABEL;
  return formatMoney(limitUsd);
}

/**
 * A stored amount as editable plain-decimal text, for seeding a cap field
 * (and as that field's placeholder). `String(1e-7)` is `'1e-7'` and
 * `String(1e21)` is `'1e+21'` — exponent forms {@link parseAmountInput}
 * rightly refuses, so seeding them verbatim opened the editor with a
 * silently disabled Save and an error that stayed hidden until touched.
 * Expanding the exponent (sign preserved) keeps sub-cent and very large
 * caps editable, and is shared by the seed, the placeholder and the dirty
 * comparison so the three can never drift apart — this is the one home for
 * what used to be three local copies (workspaces, key form, guardrails).
 *
 * A non-finite value has no decimal text: `String(value)` is returned
 * verbatim so the parser rejects it visibly, rather than seeding a false
 * `0` that reads as a real amount.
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
 * Parses a money amount a human typed into a cap field.
 *
 * Tolerates `$`, spaces and grouping separators, and understands **both**
 * decimal conventions a locale decimal pad can produce:
 *
 *   - `1,234.50` — commas are strict 3-digit thousands groups, dot is decimal
 *   - `25,50` / `12,50` — a lone comma with 1–2 trailing digits is a decimal
 *     comma (de-DE and friends)
 *   - `1.234,50` — dots are strict thousands groups, trailing comma is decimal
 *   - `1,234` — a lone comma with exactly 3 trailing digits is a thousands
 *     group, as it was before decimal commas were understood
 *
 * Anything ambiguous is **refused** (`null`), never guessed: `12,50` read as
 * the thousands form is $1,250 — a 100× weakening of the very control this
 * field sets — and `1,2345` is neither a decimal comma nor a thousands
 * group. This function has no locale of its own to consult (`Intl` under
 * Hermes reports en-US regardless of device locale, and there is no
 * localization dependency), so the separator is decided from the shape of
 * what was typed, and shapes that fit neither convention are rejected for
 * the caller to surface rather than silently concatenated into a bigger cap.
 *
 * Returns `null` for an empty field, which each caller must treat as "no cap
 * entered" — never as zero.
 */
export function parseAmountInput(raw: string): number | null {
  // **Refuse a malformed amount rather than concatenating its digits.** Only
  // the characters that may legitimately appear in a typed amount are allowed
  // through, checked on the *raw* input: `"1e3"` stripped to `"13"` is a
  // perfectly valid number thirteen times the amount typed, so a check on
  // the stripped string cannot see the problem at all. This feeds spend
  // **cap** fields, so a mis-parse silently removes a containment control
  // rather than merely looking odd — and `Number` would otherwise accept
  // `"0x10"`, `"1e3"` and `"  "` as amounts.
  if (!/^[0-9.,\s$]*$/.test(raw)) return null;
  const text = raw.trim().replace(/\$/g, '').replace(/\s+/g, '');
  if (text === '') return null;

  const hasComma = text.includes(',');
  const hasDot = text.includes('.');
  let normalized: string;
  if (!hasComma) {
    normalized = text;
  } else if (hasDot && text.lastIndexOf('.') > text.lastIndexOf(',')) {
    // en-US form (`1,234.50`, `1,234,567.89`): the dot is the decimal point,
    // so every comma before it must sit in a strict thousands group. A
    // second dot lands in the integer part and fails the group check.
    const dotAt = text.lastIndexOf('.');
    const intPart = text.slice(0, dotAt);
    const fracPart = text.slice(dotAt + 1);
    const intOk = intPart === '' || /^\d+$/.test(intPart) || /^\d{1,3}(,\d{3})*$/.test(intPart);
    if (!intOk || !/^\d*$/.test(fracPart)) return null;
    normalized = `${intPart.replace(/,/g, '')}.${fracPart}`;
  } else if (hasDot) {
    // EU form (`1.234,50`): the trailing comma is the decimal separator, so
    // every dot before it must sit in a strict thousands group and the
    // fraction is 1–2 digits, the precision a currency amount carries. A
    // plain digit run needs no grouping (`1234,50`).
    const commaAt = text.lastIndexOf(',');
    const intPart = text.slice(0, commaAt);
    const fracPart = text.slice(commaAt + 1);
    const intOk = /^\d+$/.test(intPart) || /^\d{1,3}(\.\d{3})+$/.test(intPart);
    if (!intOk || !/^\d{1,2}$/.test(fracPart)) return null;
    normalized = `${intPart.replace(/\./g, '')}.${fracPart}`;
  } else {
    // Commas only. A lone comma is decided by its trailing run: 1–2 digits
    // is a decimal comma (`25,50` → 25.5), exactly 3 in strict group shape
    // is thousands (`1,234` → 1234). Multiple commas are only ever
    // thousands groups. Anything else (`1,2345`, `1,23,456`, `25,`) fits
    // neither reading and is refused rather than concatenated.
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
