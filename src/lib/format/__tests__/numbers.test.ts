/**
 * Formatting tests.
 *
 * These encode the decisions that are easy to regress and expensive to get
 * wrong: a cached prompt token costs ~2e-7 USD, and a naive toFixed(2) renders
 * every real cost on the app as "$0.00". That is the single most damaging bug
 * a spend dashboard can have, so it is pinned here.
 *
 * The bands are RESEARCH-SPEC §6.5's table, which is binding. Two revisions
 * moved values in it, and both are the spec's doing rather than a tolerance
 * change:
 *
 *   - Sub-cent amounts render as the bound `<$0.01`, not as a decimal tail.
 *     `$0.0000002` was accurate but unusable in a column; §6.5 states the
 *     sub-cent rule as "never `$0.00` for a real spend", and a bound satisfies
 *     it where a rounded amount would not. The *exact* figure moved to
 *     `formatExact` — a function the spec defines for exactly this ("copy the
 *     exact number" behind the KPI tile) — so nothing is lost, it is relocated
 *     from the column to the affordance. The tests below therefore pin both
 *     functions: `formatMoney` must never claim precision it does not show, and
 *     `formatExact` must never lose the real figure.
 *   - Compact values carry three significant figures (`$1.28K`), not one
 *     decimal place. §6.5's own rows say so, and one decimal rendered 1284000
 *     as `$1.3M` — a 1.5 % overstatement of the account balance.
 */

import {
  CAP_UNAVAILABLE_LABEL,
  compactNumber,
  decimalSeed,
  formatCap,
  formatDuration,
  formatDurationAxis,
  formatExact,
  formatInteger,
  formatMoney,
  formatMoneyAxis,
  formatPercent,
  formatPercentValue,
  formatPricePer1M,
  formatRate,
  formatTickValue,
  formatTokens,
  parseAmountInput,
} from '../numbers';

describe('formatMoney', () => {
  it('renders zero as a real zero, not a dash', () => {
    expect(formatMoney(0)).toBe('$0.00');
  });

  it('never rounds a real cost down to $0.00', () => {
    // A single cached prompt token on Claude Opus 5.5, and a four-hundredth of
    // a cent. Both are real spend; neither may render as $0.00 or as a bare $0.
    expect(formatMoney(0.0000002)).toBe('<$0.01');
    expect(formatMoney(0.0000042)).toBe('<$0.01');
    expect(formatMoney(0.0042)).toBe('<$0.01');
    // The bound keeps its sign, mirroring `formatPercent`: an unsigned bound
    // turns a negative adjustment (a -$0.0042 credit bucket) into what reads
    // as a tiny positive spend in lists, readouts and the chart scrubber.
    expect(formatMoney(-0.0042)).toBe('-<$0.01');
    expect(formatMoney(-0.0042, { withUnit: true })).toBe('-<$0.01 USD');
  });

  it('keeps the exact figure in formatExact, which is what it is for', () => {
    expect(formatExact(0.0000002)).toBe('$0.0000002');
    expect(formatExact(0.0000042)).toBe('$0.0000042');
    expect(formatExact(0.0042)).toBe('$0.0042');
    expect(formatExact(0.5)).toBe('$0.5000');
    // Above $1,000 the exact figure is genuinely non-compact, never $12.35K.
    expect(formatExact(12345.67)).toBe('$12,345.67');
    expect(formatExact(1284.3917)).toBe('$1,284.39');
    // Not `toFixed`-able: below 5e-13 it returns "0", which is the exact
    // failure mode the sub-cent branch exists to prevent. An exponent still
    // names the magnitude, which zero does not.
    expect(formatExact(1e-13)).toBe('$1.0e-13');
    expect(formatExact(4.9e-13)).toBe('$4.9e-13');
    expect(formatExact(5e-13)).toBe('$0.0000000000005');
    // Above a cent the two agree, by construction.
    expect(formatExact(12.3456)).toBe('$12.35');
    expect(formatExact(1.5)).toBe('$1.50');
    expect(formatExact(-12.5)).toBe('-$12.50');
  });

  it('keeps six significant figures below a cent, never crossing the bound', () => {
    // The old places formula kept ~2 significant digits: 0.00123 lost its
    // last digit and 0.009999 rounded *up to* the cent it is under. Six
    // significant figures names the charge a user copies out.
    expect(formatExact(0.00123)).toBe('$0.00123');
    expect(formatExact(0.004237)).toBe('$0.004237');
    expect(formatExact(0.009999)).toBe('$0.009999');
    expect(formatExact(0.0042)).toBe('$0.0042');
    expect(formatExact(Number.NaN)).toBe('—');
    expect(formatExact(Number.POSITIVE_INFINITY)).toBe('—');
  });

  it('uses 4 decimals between one cent and one dollar', () => {
    expect(formatMoney(0.01)).toBe('$0.0100');
    expect(formatMoney(0.5)).toBe('$0.5000');
    // The band boundary: at exactly one cent it is an amount, not a bound.
    expect(formatMoney(0.4821)).toBe('$0.4821');
  });

  it('groups thousands and uses 2 decimals above a dollar', () => {
    expect(formatMoney(1.5)).toBe('$1.50');
    expect(formatMoney(12.3456)).toBe('$12.35');
    expect(formatMoney(999.994)).toBe('$999.99');
  });

  it('promotes to 2 dp on the rounded magnitude at the $1 seam', () => {
    // [0.99995, 1) at 4 dp is '$1.0000' beside the '$1.00' at exactly 1 —
    // deciding the band on the unrounded value flipped precision across a
    // seam where the displayed dollar does not change.
    expect(formatMoney(0.99995)).toBe('$1.00');
    expect(formatMoney(0.99999)).toBe('$1.00');
    expect(formatMoney(-0.99995)).toBe('-$1.00');
    expect(formatMoney(1)).toBe('$1.00');
    // Just below the seam the 4 dp form still stands.
    expect(formatMoney(0.99994)).toBe('$0.9999');
  });

  it('compacts on the rounded magnitude at the $1K seam', () => {
    // 999.995 rounds to $1,000.00 at 2 dp — wider, and formatted differently,
    // from the $1K one cent higher. Deciding compactness on the unrounded
    // value gave '$1,000.00' beside '$1K'; the rounded magnitude promotes.
    expect(formatMoney(999.995)).toBe('$1K');
    expect(formatMoney(999.999)).toBe('$1K');
    expect(formatMoney(-999.995)).toBe('-$1K');
    // Only when compact is on: an explicit grouped rendering keeps the
    // grouped form at the same value.
    expect(formatMoney(999.995, { compact: false })).toBe('$1,000.00');
  });

  /**
   * §6.5's table has no "when asked" column: `1000 → $1K`, `1284.3917 → $1.28K`
   * and `1284000 → $1.28M` are rows of the *formatter's* contract, so they are
   * the default path and not a mode a caller opts into.
   *
   * The previous expectations here (`formatMoney(1234.5) === '$1,234.50'`,
   * `formatMoney(1234567.891) === '$1,234,567.89'`) were therefore wrong: they
   * pinned a default the binding table never describes, and the compact rows
   * were only ever checked through `{compact: true}` — so the one documented
   * output for `1000` was the one thing `formatMoney(1000)` did not produce.
   * The grouped form is still available, and is asserted below through the
   * option that now requests it explicitly.
   */
  it('compacts at and above one thousand, per §6.5, without being asked', () => {
    expect(formatMoney(1000)).toBe('$1K');
    expect(formatMoney(1284.3917)).toBe('$1.28K');
    expect(formatMoney(1234.5)).toBe('$1.23K');
    expect(formatMoney(1234567.891)).toBe('$1.23M');
    expect(formatMoney(1284000)).toBe('$1.28M');
  });

  it('still renders a grouped figure when explicitly asked for one', () => {
    expect(formatMoney(1234.5, { compact: false })).toBe('$1,234.50');
    expect(formatMoney(1234567.891, { compact: false })).toBe('$1,234,567.89');
    // A fixed number of decimals is a form-field answer ("show me the cents
    // that were typed"), so it bypasses the compact bands entirely.
    expect(formatMoney(1234.5, { decimals: 2 })).toBe('$1,234.50');
  });

  it('preserves the sign on a negative amount', () => {
    expect(formatMoney(-12.5)).toBe('-$12.50');
    expect(formatMoney(-1284.3917)).toBe('-$1.28K');
  });

  it('renders a dash for values that are not numbers', () => {
    expect(formatMoney(null)).toBe('—');
    expect(formatMoney(undefined)).toBe('—');
    expect(formatMoney(Number.NaN)).toBe('—');
    expect(formatMoney(Number.POSITIVE_INFINITY)).toBe('—');
  });

  it('names huge finite magnitudes exponentially instead of expanding them', () => {
    // The finite-only money fields admit 1e308. Unguarded, the compact path
    // printed `$1000000T` at 1e18 (and `$1e+296T` at 1e308 via the T band),
    // while the fixed-decimals path expanded to a 415-character grouped
    // string — the exact failure `formatPricePer1M`'s 1e21 guard exists for.
    expect(formatMoney(1e15)).toBe('$1e+15');
    expect(formatMoney(1e18)).toBe('$1e+18');
    expect(formatMoney(1e21)).toBe('$1e+21');
    expect(formatMoney(1e308)).toBe('$1e+308');
    expect(formatMoney(-1e308)).toBe('-$1e+308');
    // The grouped paths are guarded too: fixed decimals and an explicit
    // non-compact request both name the magnitude at the 1e21 seam.
    expect(formatMoney(1e308, { decimals: 2 })).toBe('$1e+308');
    expect(formatMoney(1e21, { compact: false })).toBe('$1e+21');
    expect(formatMoney(1e308, { withUnit: true })).toBe('$1e+308 USD');
    expect(formatMoney(1e308).length).toBeLessThan(20);
  });

  it('honours the bare, decimals and unit options', () => {
    expect(formatMoney(12.3, { bare: true })).toBe('12.30');
    expect(formatMoney(12.3, { decimals: 0 })).toBe('$12');
    expect(formatMoney(12.3, { withUnit: true })).toContain('USD');
    // `withUnit` on the fixed-decimals path was the one place it was dropped,
    // so the caller that asked for a unit got a bare figure.
    expect(formatMoney(12.3, { withUnit: true, decimals: 0 })).toBe('$12 USD');
    // The sub-cent bound was the one branch that dropped the unit.
    expect(formatMoney(0.0042, { withUnit: true })).toBe('<$0.01 USD');
    // The fixed-decimals override is used by form fields, where the user typed
    // the digits: an explicit `decimals: 0` on a real sub-dollar value must not
    // be silently replaced by the sub-cent bound.
    expect(formatMoney(0.0042, { decimals: 6 })).toBe('$0.004200');
  });

  it('never throws on an unusable decimals option', () => {
    // `decimals: NaN` used to throw a RangeError out of `toLocaleString`;
    // a non-finite request now degrades to the adaptive bands, and a finite
    // one is truncated and clamped instead of passed through raw.
    expect(() => formatMoney(12.3, { decimals: Number.NaN })).not.toThrow();
    expect(formatMoney(12.3, { decimals: Number.NaN })).toBe('$12.30');
    expect(formatMoney(12.3, { decimals: Number.POSITIVE_INFINITY })).toBe('$12.30');
    expect(formatMoney(12.3, { decimals: -2 })).toBe('$12');
    expect(formatMoney(12.3, { decimals: 99 })).toBe('$12.3000000000');
  });

  it('compacts only at or above one thousand, with three significant figures', () => {
    expect(formatMoney(999, { compact: true })).toBe('$999.00');
    expect(formatMoney(15300, { compact: true })).toBe('$15.3K');
    // Below the band, an explicit `compact: true` changes nothing: `$0.4821`
    // and `<$0.01` are the only honest renderings of those magnitudes.
    expect(formatMoney(0.4821, { compact: true })).toBe('$0.4821');
    expect(formatMoney(0.0004, { compact: true })).toBe('<$0.01');
  });
});

describe('formatTickValue', () => {
  it('uses one significant figure above the max, per §6.5', () => {
    expect(formatTickValue(0, 'money')).toBe('$0');
    expect(formatTickValue(2500, 'money')).toBe('$2.5K');
    expect(formatTickValue(5000, 'money')).toBe('$5K');
  });

  it('never renders a real axis value as a false zero', () => {
    expect(formatTickValue(0.0042, 'money')).toBe('<$0.01');
  });

  it('renders counts compactly', () => {
    expect(formatTickValue(0)).toBe('0');
    expect(formatTickValue(2500)).toBe('2.5K');
  });

  it('is scale-aware when given a domain: sub-cent ticks stay distinct', () => {
    // Four gridlines over a $0.004 domain, four different labels — the
    // single-value `<$0.01` bound above is what repeated down the axis.
    const labels = [0, 0.001, 0.002, 0.003, 0.004].map((t) => formatTickValue(t, 'money', 0.004));
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels[0]).toBe('$0');
    expect(labels).not.toContain('<$0.01');
  });

  it('renders a dash, never the literal text NaN, for a non-finite tick', () => {
    expect(formatTickValue(Number.NaN, 'money')).toBe('—');
    expect(formatTickValue(Number.NaN)).toBe('—');
    expect(formatTickValue(Number.POSITIVE_INFINITY, 'money')).toBe('—');
  });
});

describe('formatMoneyAxis', () => {
  it('never repeats the sub-cent bound down an axis', () => {
    const labels = [0, 0.001, 0.002, 0.003, 0.004].map((t) => formatMoneyAxis(t, 0.004));
    expect(labels).toEqual(['$0', '$0.001', '$0.002', '$0.003', '$0.004']);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('compacts at thousands and trims below them', () => {
    expect(formatMoneyAxis(0, 5000)).toBe('$0');
    expect(formatMoneyAxis(2500, 5000)).toBe('$2.5K');
    expect(formatMoneyAxis(5000, 5000)).toBe('$5K');
    expect(formatMoneyAxis(0.5, 5)).toBe('$0.5');
    expect(formatMoneyAxis(2.5, 5)).toBe('$2.5');
    // No domain: the tick's own magnitude is the domain, still distinct.
    expect(formatMoneyAxis(0.0042)).toBe('$0.0042');
  });

  it('renders a dash for non-finite values', () => {
    expect(formatMoneyAxis(Number.NaN)).toBe('—');
    expect(formatMoneyAxis(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatMoneyAxis(null)).toBe('—');
  });

  it('stays distinct below ~1e-11 dollars instead of clamping into duplicates', () => {
    // Past the 12-place cap, fixed notation rounds neighbouring sub-1e-11
    // ticks up into the next tick's label. The domain switches to
    // exponential naming rather than clamping to 12 dp.
    const domain = 1e-12;
    const ticks = [0, 2.5e-13, 5e-13, 7.5e-13, 1e-12];
    const labels = ticks.map((t) => formatMoneyAxis(t, domain));
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels[0]).toBe('$0');
    expect(labels[1]).toBe('$2.5e-13');
    expect(labels[4]).toBe('$1e-12');
    // And at a 1e-11 domain (13 places needed) the labels still never repeat.
    const labels11 = [0, 2.5e-12, 5e-12, 7.5e-12, 1e-11].map((t) => formatMoneyAxis(t, 1e-11));
    expect(new Set(labels11).size).toBe(labels11.length);
  });
});

describe('formatDurationAxis', () => {
  it('names milliseconds, seconds, minutes, hours — never a compact suffix', () => {
    expect(formatDurationAxis(0)).toBe('0ms');
    expect(formatDurationAxis(250)).toBe('250ms');
    expect(formatDurationAxis(1000)).toBe('1s');
    expect(formatDurationAxis(1200)).toBe('1.2s');
    expect(formatDurationAxis(2000)).toBe('2s');
    expect(formatDurationAxis(12_500)).toBe('12.5s');
    expect(formatDurationAxis(90_000)).toBe('1.5m');
    expect(formatDurationAxis(120_000)).toBe('2m');
    expect(formatDurationAxis(3_600_000)).toBe('1h');
    // The compact trap this exists to avoid: 1000ms is not "1K".
    expect(formatDurationAxis(1000)).not.toContain('K');
  });

  it('keeps fractional milliseconds instead of rounding sub-second ticks to whole ms', () => {
    // Rounding the sub-second band to integer ms labelled a real 0.4ms
    // measurement a false `0ms` and collapsed fractional steps into
    // duplicate axis labels (`0ms|1ms|1ms|2ms|2ms`).
    expect(formatDurationAxis(0.4)).toBe('0.4ms');
    expect(formatDurationAxis(0.5)).toBe('0.5ms');
    expect(formatDurationAxis(1.5)).toBe('1.5ms');
    expect(formatDurationAxis(250.25)).toBe('250.25ms');
    expect(formatDurationAxis(-0.5)).toBe('-0.5ms');
    const labels = [0, 0.5, 1, 1.5, 2].map((t) => formatDurationAxis(t));
    expect(labels).toEqual(['0ms', '0.5ms', '1ms', '1.5ms', '2ms']);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('falls through to seconds when the 2dp sub-second rendering reaches 1000ms', () => {
    expect(formatDurationAxis(999.999)).toBe('1s');
    expect(formatDurationAxis(1000)).toBe('1s');
  });

  it('renders a dash for non-finite values', () => {
    expect(formatDurationAxis(Number.NaN)).toBe('—');
    expect(formatDurationAxis(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatDurationAxis(null)).toBe('—');
  });

  it('promotes at the display-precision seam instead of printing 60s/60m', () => {
    // Checking the unrounded value against 60 printed "60s" for
    // 59,950-59,999ms and "60m" just under an hour, while the next
    // millisecond printed "1m"/"1h". Round first, then promote.
    expect(formatDurationAxis(59_949)).toBe('59.9s');
    expect(formatDurationAxis(59_950)).toBe('1m');
    expect(formatDurationAxis(59_999)).toBe('1m');
    expect(formatDurationAxis(3_599_499)).toBe('1h');
    expect(formatDurationAxis(3_599_500)).toBe('1h');
    expect(formatDurationAxis(3_599_999)).toBe('1h');
    // Just below the minute seam the seconds form still stands.
    expect(formatDurationAxis(59_000)).toBe('59s');
  });
});

describe('formatPricePer1M', () => {
  it('trims trailing zeros at every magnitude', () => {
    expect(formatPricePer1M(0.06)).toBe('$0.06');
    expect(formatPricePer1M(0.24)).toBe('$0.24');
    expect(formatPricePer1M(0.3)).toBe('$0.3');
    expect(formatPricePer1M(3)).toBe('$3');
    expect(formatPricePer1M(3.0)).toBe('$3');
    expect(formatPricePer1M(0.6375)).toBe('$0.6375');
    expect(formatPricePer1M(0.0214)).toBe('$0.0214');
    expect(formatPricePer1M(2.63)).toBe('$2.63');
    expect(formatPricePer1M(0)).toBe('$0');
    expect(formatPricePer1M(75)).toBe('$75');
    expect(formatPricePer1M(1250)).toBe('$1,250');
  });

  it('names a huge finite price exponentially instead of expanding every digit', () => {
    // The finite-only price field admits 1e308, which grouped formatting
    // expanded to a 309-digit integer in a narrow fact slot — while the
    // prompt/completion prices of the same magnitude declined to
    // "Not priced" via their Infinity guard.
    expect(formatPricePer1M(1e308)).toBe('$1e+308');
    expect(formatPricePer1M(-1e308)).toBe('-$1e+308');
    expect(formatPricePer1M(1e21)).toBe('$1e+21');
    // Below the seam the grouped form stands.
    expect(formatPricePer1M(1250)).toBe('$1,250');
  });

  it('renders a dash for absent or non-finite prices, never NaN', () => {
    expect(formatPricePer1M(null)).toBe('—');
    expect(formatPricePer1M(undefined)).toBe('—');
    expect(formatPricePer1M(Number.NaN)).toBe('—');
    expect(formatPricePer1M(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('formatPercentValue', () => {
  it('keeps the direction on a sub-tenth bound', () => {
    // An unsigned `<0.1%` on a negative delta states the opposite of what
    // happened, which is how a 3 % drop reads as a tiny rise.
    expect(formatPercentValue(-0.05)).toBe('-<0.1%');
    expect(formatPercentValue(0.05)).toBe('<0.1%');
    expect(formatPercentValue(0)).toBe('0.0%');
    expect(formatPercentValue(73.42)).toBe('73.4%');
  });

  it('derives the bound from the requested precision, consistently per call', () => {
    // The fixed `<0.1%` bound ignored `decimals`: at 4 dp a 0.005% share was
    // still told `<0.1%`. One bound precision per call, at 10^-places.
    expect(formatPercentValue(0.4, 0)).toBe('<1%');
    expect(formatPercentValue(0.005, 0)).toBe('<1%');
    expect(formatPercentValue(0.005, 2)).toBe('<0.01%');
    expect(formatPercentValue(0.05, 2)).toBe('0.05%');
    expect(formatPercentValue(0.005, 4)).toBe('0.0050%');
    expect(formatPercentValue(0.00005, 4)).toBe('<0.0001%');
    expect(formatPercentValue(-0.05)).toBe('-<0.1%');
  });

  it('owns the % suffix and survives an unusable decimals request', () => {
    // The suffix is the formatter's: callers must not append a literal `%`.
    expect(formatPercentValue(91.7)).toBe('91.7%');
    expect(formatPercentValue(91.7)).not.toContain('%%');
    // NaN used to become 0 dp via toFixed; >100 used to throw. Both degrade
    // to this function's 1 dp default / the 0..4 clamp.
    expect(() => formatPercentValue(73.42, Number.NaN)).not.toThrow();
    expect(formatPercentValue(73.42, Number.NaN)).toBe('73.4%');
    expect(formatPercentValue(73.42, 250)).toBe('73.4200%');
    expect(formatPercentValue(Number.NaN)).toBe('—');
    expect(formatPercentValue(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('compactNumber', () => {
  it('leaves sub-thousand values alone', () => {
    expect(compactNumber(999)).toBe('999');
  });

  it('renders a dash for non-finite values instead of the text NaN', () => {
    // This fall-through is what put the literal "NaN" on a chart axis.
    expect(compactNumber(Number.NaN)).toBe('—');
    expect(compactNumber(Number.POSITIVE_INFINITY)).toBe('—');
    expect(compactNumber(Number.NEGATIVE_INFINITY)).toBe('—');
  });

  it('scales by thousands, millions, billions, trillions', () => {
    expect(compactNumber(1500)).toBe('1.5K');
    expect(compactNumber(15000)).toBe('15K');
    expect(compactNumber(1500000)).toBe('1.5M');
    expect(compactNumber(1500000000)).toBe('1.5B');
    expect(compactNumber(1500000000000)).toBe('1.5T');
  });

  it('promotes a value that rounds up into the next unit', () => {
    // 999,999 scales to 1000.00K. "1000K" is both wider than the figure it
    // replaces and a unit nobody reads; the rounded value belongs in the next
    // unit up. The same carry happens at every level.
    expect(compactNumber(999_999)).toBe('1M');
    expect(compactNumber(999_999_999)).toBe('1B');
    expect(compactNumber(999_999_999_999)).toBe('1T');
    // Just below the carry: the K form is still the right one, and at/above
    // 100 in its unit the third digit is dropped for width (the §6.5 rule).
    expect(compactNumber(999_400)).toBe('999K');
    expect(compactNumber(12_400)).toBe('12.4K');
  });

  it('names magnitudes past the T band exponentially instead of printing 1000T', () => {
    // T is the largest unit that exists: 1e15 scaled to 1000T, 1e18 to
    // 1000000T, 1e21 to 1000000000T — wider than the figure replaced and
    // unreadable in the hero/tile. From 1e15 the magnitude is named
    // exponentially, sign preserved.
    expect(compactNumber(1e15)).toBe('1e+15');
    expect(compactNumber(1.5e15)).toBe('1.5e+15');
    expect(compactNumber(1e18)).toBe('1e+18');
    expect(compactNumber(1e21)).toBe('1e+21');
    expect(compactNumber(1e308)).toBe('1e+308');
    expect(compactNumber(-1e15)).toBe('-1e+15');
    // The rounding carry into T's thousand goes exponential too, instead
    // of the unpromotable `1000T`.
    expect(compactNumber(999_999_999_999_999)).toBe('1e+15');
    // Just below the seam the T form still stands.
    expect(compactNumber(9e14)).toBe('900T');
  });
});

describe('formatTokens', () => {
  it('is exact below one thousand, at one precision everywhere', () => {
    // The old 10k threshold rendered 9,999 exact beside 12.5K compact in the
    // same stat row. One precision: exact under 1K, compact from 1K.
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(0)).toBe('0');
  });

  it('compacts at and above one thousand, three significant figures', () => {
    expect(formatTokens(1000)).toBe('1K');
    expect(formatTokens(9999)).toBe('10K');
    expect(formatTokens(150000)).toBe('150K');
    expect(formatTokens(12500)).toBe('12.5K');
    expect(formatTokens(5_110_000_000)).toBe('5.11B');
    expect(formatTokens(3_000_000_000)).toBe('3B');
    // 9999 -> '10K' collides with 10000 -> '10K' by accepted 3-significant-figure rounding (documented in numbers.ts).
  });

  it('can be forced exact', () => {
    expect(formatTokens(150000, false)).toBe('150,000');
    expect(formatTokens(1234.6, false)).toBe('1,235');
  });

  it('compacts on the rounded magnitude at the 1,000 seam', () => {
    // 999.6 rounds to the integer 1,000, so it takes the compact form
    // beside 1000 ('1K') — deciding on the raw value rendered '1,000'
    // exact against '1K' compact for the same displayed quantity.
    expect(formatTokens(999.6)).toBe('1K');
    expect(formatTokens(1000)).toBe('1K');
    expect(formatTokens(-999.6)).toBe('-1K');
    // Just below the seam it stays exact.
    expect(formatTokens(999.4)).toBe('999');
  });

  it('names huge token counts exponentially instead of a millionfold T', () => {
    // Via `compactNumber` on the compact path, via `formatInteger`'s 1e21
    // seam when forced exact: never `1000000T` or a 309-digit integer.
    expect(formatTokens(1e30)).toBe('1e+30');
    expect(formatTokens(1e308)).toBe('1e+308');
    expect(formatTokens(1e21, false)).toBe('1e+21');
  });

  it('rounds fractional token counts below the compact threshold', () => {
    expect(formatTokens(123.6)).toBe('124');
    expect(formatTokens(Number.NaN)).toBe('—');
    expect(formatTokens(null)).toBe('—');
  });
});

describe('formatPercent', () => {
  it('guards a zero denominator rather than returning NaN', () => {
    expect(formatPercent(Number.NaN)).toBe('—');
    expect(formatPercent(null)).toBe('—');
  });

  it('keeps a real sub-percent value instead of flattening it', () => {
    // 0.01% is a true, meaningful figure and must not be rounded to a bound.
    expect(formatPercent(0.0001)).toBe('0.01%');
  });

  it('bounds only what would otherwise render as a flat zero', () => {
    expect(formatPercent(0.0000001)).toBe('<0.01%');
  });

  it('renders exact zero without a bound', () => {
    expect(formatPercent(0)).toBe('0%');
  });

  it('bounds a real share that would round to zero at the requested precision', () => {
    // 0.4 % of a spend breakdown next to a bar with visible length is not 0 %.
    // The fixed-precision branch used to answer `pct.toFixed(0)`, so every
    // share under half a percent printed a confident "0%" — the same false zero
    // `<$0.01` exists to prevent for money, and the same bound the adaptive
    // path already gives below 0.01 %.
    expect(formatPercent(0.004, { decimals: 0 })).toBe('<1%');
    expect(formatPercent(0.0004, { decimals: 1 })).toBe('<0.1%');
    expect(formatPercent(-0.0004, { decimals: 1 })).toBe('-<0.1%');
    // A true zero is still a zero: there is no quantity being rounded away.
    expect(formatPercent(0, { decimals: 0 })).toBe('0%');
    // And a value that survives the precision keeps its ordinary rendering.
    expect(formatPercent(0.012, { decimals: 0 })).toBe('1%');
    expect(formatPercent(0.456, { decimals: 0 })).toBe('46%');
  });

  it('renders an explicit sign on request', () => {
    expect(formatPercent(0.12, { withSign: true })).toBe('+12.0%');
  });

  it('honours the requested precision for tiny values, with one bound per call', () => {
    // The adaptive `<0.01%` bound used to fire before the decimals branch,
    // overriding explicit precision and mixing bound precisions in one
    // column (`<1%` for 0.4% beside `<0.01%` for 0.005% at 0 dp).
    // 0 dp: every sub-1% share takes the same `<1%` bound.
    expect(formatPercent(0.004, { decimals: 0 })).toBe('<1%');
    expect(formatPercent(0.00005, { decimals: 0 })).toBe('<1%');
    // 2 dp: sub-0.01% shares take `<0.01%`.
    expect(formatPercent(0.00005, { decimals: 2 })).toBe('<0.01%');
    // 4 dp: a 0.005% share is named exactly, not bounded away.
    expect(formatPercent(0.00005, { decimals: 4 })).toBe('0.0050%');
    expect(formatPercent(0.0000005, { decimals: 4 })).toBe('<0.0001%');
    // Adaptive (no decimals): the `<0.01%` bound still stands.
    expect(formatPercent(0.00005)).toBe('<0.01%');
  });

  it('compacts past 999% instead of printing a raw five-digit percent', () => {
    // 9,294% with no grouping beside a grouped 34,288 was the Overview bug;
    // `boundedDelta` suppresses the tiny-base case upstream, and past the
    // cap this is the form a shown percent takes.
    expect(formatPercent(92.94)).toBe('9.29K%');
    expect(formatPercent(419.37)).toBe('41.94K%');
    expect(formatPercent(-92.94)).toBe('-9.29K%');
    expect(formatPercent(92.94, { withSign: true })).toBe('+9.29K%');
    // The seam: 999.6% must not render as the ungrouped "1000%".
    expect(formatPercent(9.996)).toBe('1K%');
    expect(formatPercent(9.99)).toBe('999%');
  });

  it('promotes to 1 dp on the rounded magnitude at the 1% seam', () => {
    // 0.996% at 2 dp is '1.00%' beside the '1.0%' at exactly 1% — deciding
    // the 2 dp band on the unrounded value flipped precision where the
    // displayed percent does not change.
    expect(formatPercent(0.00996)).toBe('1.0%');
    expect(formatPercent(0.009999)).toBe('1.0%');
    expect(formatPercent(0.01)).toBe('1.0%');
    expect(formatPercent(-0.00996)).toBe('-1.0%');
    // Just below the seam the 2 dp form still stands.
    expect(formatPercent(0.00994)).toBe('0.99%');
  });

  it('renders 0 dp once the 1 dp value rounds up to 100%', () => {
    // 99.95% at 1 dp is "100.0%" beside the "100%" at exactly 100 — equal
    // magnitudes at different precisions. Decide on the rounded magnitude.
    expect(formatPercent(0.9995)).toBe('100%');
    expect(formatPercent(0.9996)).toBe('100%');
    expect(formatPercent(1)).toBe('100%');
    // The sign survives the promotion, as it does on every other branch.
    expect(formatPercent(-0.9996)).toBe('-100%');
    expect(formatPercent(0.9994)).toBe('99.9%');
    // And on the grouped 100–999% branch below the seam, where `abs` would
    // otherwise render a drop as a gain.
    expect(formatPercent(-1.2345)).toBe('-123%');
    expect(formatPercent(1.2345)).toBe('123%');
  });

  it('groups thousands when an explicit precision is requested', () => {
    // Compacting here would discard the decimals the caller asked for.
    expect(formatPercent(12.345, { decimals: 2 })).toBe('1,234.50%');
    expect(formatPercent(-12.345, { decimals: 2 })).toBe('-1,234.50%');
  });

  it('sanitises decimals instead of throwing or silently rendering 0 dp', () => {
    expect(() => formatPercent(0.5, { decimals: Number.NaN })).not.toThrow();
    // Non-finite degrades to the adaptive bands (1 dp at this magnitude),
    // not toFixed(NaN)'s silent 0 dp.
    expect(formatPercent(0.5, { decimals: Number.NaN })).toBe('50.0%');
    expect(formatPercent(0.5, { decimals: Number.POSITIVE_INFINITY })).toBe('50.0%');
    // Finite requests are truncated and clamped to 0..4.
    expect(formatPercent(0.456, { decimals: 2.9 })).toBe('45.60%');
    expect(formatPercent(0.456, { decimals: -3 })).toBe('46%');
    expect(formatPercent(0.456, { decimals: 99 })).toBe('45.6000%');
  });

  it('renders a dash for every non-finite ratio', () => {
    expect(formatPercent(Number.NaN)).toBe('—');
    expect(formatPercent(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatPercent(Number.NEGATIVE_INFINITY)).toBe('—');
    expect(formatPercent(undefined)).toBe('—');
    // Finite, but scaling it by 100 overflows — still a dash, never `—%`.
    expect(formatPercent(1e308)).toBe('—');
  });
});

describe('formatDuration', () => {
  it('renders milliseconds below a second', () => {
    expect(formatDuration(840)).toBe('840 ms');
  });

  it('bounds a positive sub-half-millisecond latency instead of a false zero', () => {
    // Rounding 0.4 ms to whole milliseconds printed '0 ms' — visible and
    // a11y alike — for a positive measurement. The bound names it; exact
    // zero stays '0 ms', and 0.5 ms rounds up to a real '1 ms'.
    expect(formatDuration(0.4)).toBe('<1 ms');
    expect(formatDuration(-0.4)).toBe('-<1 ms');
    expect(formatDuration(0)).toBe('0 ms');
    expect(formatDuration(0.5)).toBe('1 ms');
  });

  it('renders seconds with precision that suits the magnitude', () => {
    expect(formatDuration(1500)).toBe('1.5 s');
    expect(formatDuration(42_000)).toBe('42 s');
  });

  it('renders minutes and seconds past a minute', () => {
    expect(formatDuration(125_000)).toBe('2 m 05 s');
  });

  it('promotes on the rounded magnitude at every unit seam', () => {
    // 999.5 ms used to render '1000 ms' while the axis said '1s' — the Usage
    // latency headline and its own chart axis disagreed at ~1 s. Rounding to
    // whole milliseconds first keeps the two in step at each boundary.
    expect(formatDuration(999.4)).toBe('999 ms');
    expect(formatDuration(999.5)).toBe('1 s');
    expect(formatDuration(59_999.5)).toBe('1 m 00 s');
    expect(formatDuration(3_599_999)).toBe('1 h 00 m');
    expect(formatDuration(3_600_000)).toBe('1 h 00 m');
    expect(formatDuration(7_200_000)).toBe('2 h 00 m');
  });

  it('decomposes negative durations instead of printing raw milliseconds', () => {
    expect(formatDuration(-840)).toBe('-840 ms');
    expect(formatDuration(-1500)).toBe('-1.5 s');
    expect(formatDuration(-70_000)).toBe('-1 m 10 s');
    expect(formatDuration(-999.5)).toBe('-1 s');
  });

  it('returns a dash for null', () => {
    expect(formatDuration(null)).toBe('—');
  });

  it('names a huge duration exponentially instead of an exponent mid-figure', () => {
    // 1e308 ms decomposed to `2.777…e+301 h 10 m` — an exponent stranded
    // inside the hours figure of the number it was sizing. Past 1e15 ms
    // the magnitude is named in the input unit on both duration surfaces.
    expect(formatDuration(1e15)).toBe('1e+15 ms');
    expect(formatDuration(1e308)).toBe('1e+308 ms');
    expect(formatDuration(-1e308)).toBe('-1e+308 ms');
    expect(formatDurationAxis(1e308)).toBe('1e+308ms');
    // Ordinary magnitudes keep their decomposition.
    expect(formatDuration(7_200_000)).toBe('2 h 00 m');
  });
});

describe('decimalSeed', () => {
  it('expands exponent forms into plain decimal text the amount parser accepts', () => {
    // `String(1e21)` / `String(1e-7)` are exponent forms `parseAmountInput`
    // refuses; seeding them verbatim opened a cap editor with Save silently
    // disabled. The seed — and the placeholder built from it — must be the
    // expanded digits.
    expect(decimalSeed(1e21)).toBe('1000000000000000000000');
    expect(decimalSeed(1e-7)).toBe('0.0000001');
    expect(decimalSeed(1.5e-7)).toBe('0.00000015');
    expect(parseAmountInput(decimalSeed(1e21))).toBe(1e21);
    expect(parseAmountInput(decimalSeed(1e-7))).toBe(1e-7);
  });

  it('preserves the sign and leaves plain decimals untouched', () => {
    expect(decimalSeed(-500)).toBe('-500');
    expect(decimalSeed(-1e-7)).toBe('-0.0000001');
    expect(decimalSeed(-1.5e3)).toBe('-1500');
    expect(decimalSeed(500)).toBe('500');
    expect(decimalSeed(12.5)).toBe('12.5');
    expect(decimalSeed(0)).toBe('0');
  });

  it('returns a non-finite value verbatim rather than a false zero', () => {
    // No decimal text exists for these; the parser rejects the literal
    // visibly instead of the field seeding a confident `0`.
    expect(decimalSeed(Number.NaN)).toBe('NaN');
    expect(decimalSeed(Number.POSITIVE_INFINITY)).toBe('Infinity');
    expect(parseAmountInput(decimalSeed(Number.NaN))).toBeNull();
  });
});

describe('formatInteger', () => {
  it('groups and rounds', () => {
    expect(formatInteger(1234567.8)).toBe('1,234,568');
  });

  it('never renders a negative zero', () => {
    // Math.round(-0.4) is -0, and Intl formats it signed: '-0' for a count
    // that rounded to nothing. Reachable via formatTokens on negative
    // fractional counts.
    expect(formatInteger(-0.4)).toBe('0');
    expect(formatInteger(-0.4)).not.toBe('-0');
    expect(formatTokens(-0.4)).toBe('0');
  });
});

describe('formatRate', () => {
  it('keeps the sign on the sub-resolution bound', () => {
    // An unsigned bound renders −0.02 identical to +0.02 — the failure
    // formatMoney/formatPercent were fixed to avoid on their bounds.
    expect(formatRate(-0.02, 'tok/s')).toBe('-<0.1 tok/s');
    expect(formatRate(0.02, 'tok/s')).toBe('<0.1 tok/s');
    expect(formatRate(-42.5, 'tok/s')).toBe('-43 tok/s');
    expect(formatRate(0, 'tok/s')).toBe('0.0 tok/s');
    expect(formatRate(null, 'tok/s')).toBe('—');
  });

  it('drops the decimal on the rounded magnitude at the 10 tok/s seam', () => {
    // 9.96 at 1 dp is '10.0 tok/s' beside the '10 tok/s' at exactly 10 —
    // deciding precision on the unrounded value flipped it across the seam.
    expect(formatRate(9.96, 'tok/s')).toBe('10 tok/s');
    expect(formatRate(9.99, 'tok/s')).toBe('10 tok/s');
    expect(formatRate(10, 'tok/s')).toBe('10 tok/s');
    expect(formatRate(-9.96, 'tok/s')).toBe('-10 tok/s');
    // Just below the seam the 1 dp form still stands.
    expect(formatRate(9.94, 'tok/s')).toBe('9.9 tok/s');
  });

  it('names a huge rate exponentially instead of a sixteen-digit string', () => {
    // `toFixed` printed `1e+21` only by accident past 1e21 (with the full
    // mantissa), and a bare sixteen-digit integer at 1e15. Past 1e15 the
    // magnitude is named exponentially, trimmed, sign preserved.
    expect(formatRate(1e15, 'tok/s')).toBe('1e+15 tok/s');
    expect(formatRate(1.5e21, 'tok/s')).toBe('1.5e+21 tok/s');
    expect(formatRate(1e308, 'tok/s')).toBe('1e+308 tok/s');
    expect(formatRate(-1e21, 'tok/s')).toBe('-1e+21 tok/s');
  });
});

describe('formatCap', () => {
  it('reads a zero cap as no cap, not as a cap that has been hit', () => {
    // Every OpenRouter write route stores `0` to mean "cleared", so a zero row
    // is an uncapped budget. `$0.00` would assert the opposite.
    // The one standing wording (`NO_SPEND_CAP_LABEL`): a statement value,
    // so never the shorter editor label "No limit" or a card-local
    // translation like "Uncapped" for the same state.
    expect(formatCap(0)).toBe('No spend cap');
    expect(formatCap(null)).toBe('No spend cap');
    expect(formatCap(undefined)).toBe('No spend cap');
  });

  it('never presents a negative (invalid) cap as a functioning cap', () => {
    // `formatCap(-5)` used to fall through to `formatMoney` and render
    // `-$5.00` — containment that does not exist, beside a workspace budget
    // row's "Spend not shown". The shared formatter now owns the guard the
    // guardrail card carried locally, in that card's wording.
    expect(formatCap(-5)).toBe('Cap unavailable');
    expect(formatCap(-5)).toBe(CAP_UNAVAILABLE_LABEL);
    expect(formatCap(-0.5)).toBe('Cap unavailable');
    expect(formatCap(-500)).toBe(CAP_UNAVAILABLE_LABEL);
    expect(formatCap(-5)).not.toContain('-$');
    expect(formatCap(-500)).not.toContain('-$');
  });

  it('renders a real amount as money', () => {
    expect(formatCap(25)).toBe('$25.00');
    // Above a thousand a cap follows §6.5's money table like every other
    // figure; the cap's *value* is unaffected, only its width.
    expect(formatCap(1234.5)).toBe('$1.23K');
  });
});

describe('parseAmountInput', () => {
  it('tolerates the characters a person actually types', () => {
    expect(parseAmountInput('$25')).toBe(25);
    expect(parseAmountInput(' 1,234.50 ')).toBe(1234.5);
    expect(parseAmountInput('25.00')).toBe(25);
  });

  it('returns null for an empty field, never zero', () => {
    // Each caller treats null as "no cap entered" and then validates it, so
    // collapsing an empty field to 0 would save a $0 cap the user never chose.
    expect(parseAmountInput('')).toBeNull();
    expect(parseAmountInput('$')).toBeNull();
    expect(parseAmountInput('   ')).toBeNull();
  });

  it('refuses a malformed amount instead of concatenating its digits', () => {
    // The permissive strip is what makes `$1,234.50` work, and it is also
    // what turned "1e3" into 13 — a *valid* number thirteen times the amount
    // typed. These are spend **cap** fields, so that mistake silently removes
    // a containment control rather than merely looking odd, and a check on the
    // already-stripped string cannot see it.
    expect(parseAmountInput('1e3')).toBeNull();
    expect(parseAmountInput('1.2.3')).toBeNull();
    expect(parseAmountInput('..5')).toBeNull();
    expect(parseAmountInput('.')).toBeNull();
    expect(parseAmountInput('1-2')).toBeNull();
    // `Number` would happily read these as amounts; a cap field must not.
    expect(parseAmountInput('0x10')).toBeNull();
    expect(parseAmountInput('Infinity')).toBeNull();
  });

  it('still reads the leading- and trailing-dot forms people type', () => {
    expect(parseAmountInput('.5')).toBe(0.5);
    expect(parseAmountInput('5.')).toBe(5);
  });

  it('reads a decimal comma as a decimal, not as concatenated digits', () => {
    // The bug: stripping the comma turned '25,50' into 2550 — a $2,550 cap
    // minted for a $25.50 intent, and the same ×100 written over an existing
    // key from its detail screen. A lone comma with 1–2 trailing digits is
    // the decimal comma a de-DE decimal pad produces.
    expect(parseAmountInput('25,50')).toBe(25.5);
    expect(parseAmountInput('12,50')).toBe(12.5);
    expect(parseAmountInput('1,5')).toBe(1.5);
    expect(parseAmountInput('25,5')).toBe(25.5);
    expect(parseAmountInput(',5')).toBe(0.5);
    expect(parseAmountInput('$25,50')).toBe(25.5);
  });

  it('reads EU thousands dots with a decimal comma', () => {
    expect(parseAmountInput('1.234,56')).toBe(1234.56);
    expect(parseAmountInput('1.234,50')).toBe(1234.5);
    expect(parseAmountInput('1.234.567,89')).toBe(1234567.89);
    // No grouping is also fine: the comma alone decides.
    expect(parseAmountInput('1234,50')).toBe(1234.5);
  });

  it('keeps strict thousands groups as thousands', () => {
    // Pinned behaviour that must not move while decimal commas are added.
    expect(parseAmountInput('1,234.50')).toBe(1234.5);
    expect(parseAmountInput('2,500')).toBe(2500);
    expect(parseAmountInput('1,234')).toBe(1234);
    expect(parseAmountInput('1,234,567')).toBe(1234567);
    expect(parseAmountInput('1,234,567.89')).toBe(1234567.89);
    expect(parseAmountInput('12,345')).toBe(12345);
  });

  it('refuses ambiguous comma shapes instead of guessing a bigger cap', () => {
    // Neither a decimal comma (1–2 fractional digits) nor strict 3-digit
    // thousands groups: each of these silently concatenated to a different
    // (larger) amount under the old strip-everything parse.
    expect(parseAmountInput('1,2345')).toBeNull();
    expect(parseAmountInput('12,34,56')).toBeNull();
    expect(parseAmountInput('1,23,456')).toBeNull();
    expect(parseAmountInput('12,3456')).toBeNull();
    expect(parseAmountInput('25,')).toBeNull();
    expect(parseAmountInput(',')).toBeNull();
    expect(parseAmountInput('12,34.50')).toBeNull();
    expect(parseAmountInput('1.23,50')).toBeNull();
    expect(parseAmountInput('1,234.567,89')).toBeNull();
  });
});
