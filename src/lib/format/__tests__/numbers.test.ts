/**
 * Formatting tests.
 *
 * These encode the decisions that are easy to regress and expensive to get
 * wrong: a cached prompt token costs ~2e-7 USD, and a naive toFixed(2) renders
 * every real cost on the app as "$0.00". That is the single most damaging bug
 * a spend dashboard can have, so it is pinned here.
 */

import {
  compactNumber,
  formatCap,
  formatDuration,
  formatInteger,
  formatMoney,
  formatPercent,
  formatThroughput,
  formatTokens,
  parseAmountInput,
} from '../numbers';

describe('formatMoney', () => {
  it('renders zero as a real zero, not a dash', () => {
    expect(formatMoney(0)).toBe('$0.00');
  });

  it('never rounds a real cost down to $0.00', () => {
    // A single cached prompt token on Claude Opus 5.5.
    expect(formatMoney(0.0000002)).toBe('$0.0000002');
    expect(formatMoney(0.0000042)).toBe('$0.0000042');
  });

  it('uses 4 decimals between one cent and one dollar', () => {
    expect(formatMoney(0.0042)).toBe('$0.0042');
    expect(formatMoney(0.5)).toBe('$0.5000');
  });

  it('never reports a real cost as a bare $0', () => {
    // `toFixed` returns "0" for anything below 5e-13, so the sub-cent branch
    // used to print "$0" — a confident zero for spend that happened, on a
    // screen whose whole rule is that an unrenderable amount is never zero.
    expect(formatMoney(1e-13)).toBe('$1.0e-13');
    expect(formatMoney(4.9e-13)).toBe('$4.9e-13');
    // Just above the floor it is still an exact decimal, not an exponent.
    expect(formatMoney(5e-13)).toBe('$0.0000000000005');
  });

  it('groups thousands and uses 2 decimals above a dollar', () => {
    expect(formatMoney(1.5)).toBe('$1.50');
    expect(formatMoney(1234.5)).toBe('$1,234.50');
    expect(formatMoney(1234567.891)).toBe('$1,234,567.89');
  });

  it('preserves the sign on a negative amount', () => {
    expect(formatMoney(-12.5)).toBe('-$12.50');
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
  });

  it('compacts only at or above one thousand', () => {
    expect(formatMoney(999, { compact: true })).toBe('$999.00');
    expect(formatMoney(1234, { compact: true })).toBe('$1.2K');
    expect(formatMoney(1234567, { compact: true })).toBe('$1.2M');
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
    expect(formatCap(1234.5)).toBe('$1,234.50');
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
