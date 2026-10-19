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
  compactNumber,
  formatCap,
  formatDuration,
  formatExact,
  formatInteger,
  formatMoney,
  formatPercent,
  formatPercentValue,
  formatThroughput,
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
    // The bound is a magnitude claim, so it carries no sign of its own: a
    // credit of the same size is still a sub-cent amount, and `-$0.01` would be
    // a different (and false) statement about direction.
    expect(formatMoney(-0.0042)).toBe('<$0.01');
  });

  it('keeps the exact figure in formatExact, which is what it is for', () => {
    expect(formatExact(0.0000002)).toBe('$0.0000002');
    expect(formatExact(0.0000042)).toBe('$0.0000042');
    expect(formatExact(0.0042)).toBe('$0.0042');
    expect(formatExact(0.5)).toBe('$0.5000');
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

  it('honours the bare, decimals and unit options', () => {
    expect(formatMoney(12.3, { bare: true })).toBe('12.30');
    expect(formatMoney(12.3, { decimals: 0 })).toBe('$12');
    expect(formatMoney(12.3, { withUnit: true })).toContain('USD');
    // `withUnit` on the fixed-decimals path was the one place it was dropped,
    // so the caller that asked for a unit got a bare figure.
    expect(formatMoney(12.3, { withUnit: true, decimals: 0 })).toBe('$12 USD');
    // The fixed-decimals override is used by form fields, where the user typed
    // the digits: an explicit `decimals: 0` on a real sub-dollar value must not
    // be silently replaced by the sub-cent bound.
    expect(formatMoney(0.0042, { decimals: 6 })).toBe('$0.004200');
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
});

describe('compactNumber', () => {
  it('leaves sub-thousand values alone', () => {
    expect(compactNumber(999)).toBe('999');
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
});

describe('formatTokens', () => {
  it('is exact below ten thousand', () => {
    expect(formatTokens(9999)).toBe('9,999');
  });

  it('compacts above ten thousand', () => {
    expect(formatTokens(150000)).toBe('150K');
    expect(formatTokens(12500)).toBe('12.5K');
  });

  it('can be forced exact', () => {
    expect(formatTokens(150000, false)).toBe('150,000');
  });

  it('rounds fractional token counts', () => {
    expect(formatTokens(1234.6)).toBe('1,235');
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
});

describe('formatDuration', () => {
  it('renders milliseconds below a second', () => {
    expect(formatDuration(840)).toBe('840 ms');
  });

  it('renders seconds with precision that suits the magnitude', () => {
    expect(formatDuration(1500)).toBe('1.5 s');
    expect(formatDuration(42_000)).toBe('42 s');
  });

  it('renders minutes and seconds past a minute', () => {
    expect(formatDuration(125_000)).toBe('2 m 05 s');
  });

  it('returns a dash for null', () => {
    expect(formatDuration(null)).toBe('—');
  });
});

describe('formatThroughput', () => {
  it('refuses to divide by a non-positive window', () => {
    expect(formatThroughput(10, 0)).toBe('—');
    expect(formatThroughput(10, -1)).toBe('—');
  });

  it('scales the unit to the rate', () => {
    expect(formatThroughput(600, 60)).toBe('10/s');
    expect(formatThroughput(300, 60)).toBe('5.0/s');
    expect(formatThroughput(60, 60)).toBe('1.0/s');
    expect(formatThroughput(30, 3600)).toBe('30/hr');
    // A daily-average rate must never round to a false zero.
    expect(formatThroughput(1, 86400)).toBe('<1/hr');
    expect(formatThroughput(60, 86400)).toBe('2.5/hr');
  });
});

describe('formatInteger', () => {
  it('groups and rounds', () => {
    expect(formatInteger(1234567.8)).toBe('1,234,568');
  });
});

describe('formatCap', () => {
  it('reads a zero cap as no cap, not as a cap that has been hit', () => {
    // Every OpenRouter write route stores `0` to mean "cleared", so a zero row
    // is an uncapped budget. `$0.00` would assert the opposite.
    expect(formatCap(0)).toBe('No limit');
    expect(formatCap(null)).toBe('No limit');
    expect(formatCap(undefined)).toBe('No limit');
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
});
