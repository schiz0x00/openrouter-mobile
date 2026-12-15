/**
 * Relative-time formatting without `Intl.RelativeTimeFormat` (missing in
 * Hermes, every device): the fallback must reproduce the `numeric: 'auto'`
 * wording (`yesterday`, not `1 day ago`), and the round-then-promote
 * cascade (3599s is "1 hour ago", never "60 minutes ago").
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;
const NOW = Date.parse('2026-09-29T12:00:00.000Z');

type DatesModule = typeof import('../dates');

/**
 * Runs `fn` against a fresh module loaded with `Intl.RelativeTimeFormat`
 * removed (how Hermes looks). The probe is lazy, so the global stays patched
 * for the whole call; `isolateModules` gives the copy its own registry.
 */
function withHermesDates<T>(fn: (mod: DatesModule) => T): T {
  const intl = Intl as unknown as { RelativeTimeFormat?: unknown };
  const original = intl.RelativeTimeFormat;
  const holder: { module?: DatesModule } = {};
  try {
    delete intl.RelativeTimeFormat;
    jest.isolateModules(() => {
      holder.module = require('../dates') as DatesModule;
    });
    if (!holder.module) throw new Error('the dates module did not load');
    return fn(holder.module);
  } finally {
    intl.RelativeTimeFormat = original;
  }
}

describe('formatRelative without Intl.RelativeTimeFormat', () => {
  it('does not throw on import or first use, the way the real engine behaves', () => {
    withHermesDates(({ formatRelative }) => {
      expect(() => formatRelative(Date.now())).not.toThrow();
    });
  });

  it('renders recent instants as "just now"', () => {
    withHermesDates(({ formatRelative }) => {
      expect(formatRelative(NOW - 30_000, NOW)).toBe('just now');
    });
  });

  it('renders minutes and hours in the past', () => {
    withHermesDates(({ formatRelative }) => {
      expect(formatRelative(NOW - 4 * MINUTE_MS, NOW)).toBe('4 minutes ago');
      expect(formatRelative(NOW - 2 * HOUR_MS, NOW)).toBe('2 hours ago');
    });
  });

  it('promotes after rounding instead of printing 60 minutes / 24 hours / 30 days', () => {
    withHermesDates(({ formatRelative }) => {
      // One second below each unit boundary (else: "60 minutes ago" etc.).
      expect(formatRelative(NOW - 3599_000, NOW)).toBe('1 hour ago');
      expect(formatRelative(NOW - 86_399_000, NOW)).toBe('yesterday');
      expect(formatRelative(NOW - 2_591_999_000, NOW)).toBe('last month');
      // The same boundaries in the future direction.
      expect(formatRelative(NOW + 3599_000, NOW)).toBe('in 1 hour');
      expect(formatRelative(NOW + 86_399_000, NOW)).toBe('tomorrow');
      expect(formatRelative(NOW + 2_591_999_000, NOW)).toBe('next month');
    });
  });

  it('uses the auto wording for a single day, rather than "1 day ago"', () => {
    withHermesDates(({ formatRelative }) => {
      expect(formatRelative(NOW - DAY_MS, NOW)).toBe('yesterday');
      expect(formatRelative(NOW + DAY_MS, NOW)).toBe('tomorrow');
    });
  });

  it('renders months in the past and future', () => {
    withHermesDates(({ formatRelative }) => {
      expect(formatRelative(NOW - MONTH_MS, NOW)).toBe('last month');
      expect(formatRelative(NOW - 2 * MONTH_MS, NOW)).toBe('2 months ago');
      expect(formatRelative(NOW + 2 * MONTH_MS, NOW)).toBe('in 2 months');
    });
  });

  it('promotes to years past twelve months, in both directions', () => {
    withHermesDates(({ formatRelative }) => {
      expect(formatRelative(NOW - 400 * DAY_MS, NOW)).toBe('last year');
      expect(formatRelative(NOW + 400 * DAY_MS, NOW)).toBe('next year');
      expect(formatRelative(NOW - 800 * DAY_MS, NOW)).toBe('2 years ago');
      expect(formatRelative(NOW + 2 * YEAR_MS, NOW)).toBe('in 2 years');
    });
  });

  it('renders an unusable value as a dash', () => {
    withHermesDates(({ formatRelative }) => {
      expect(formatRelative(null)).toBe('—');
      expect(formatRelative(undefined)).toBe('—');
      expect(formatRelative(Number.NaN)).toBe('—');
    });
  });

  it('clamps a future "last updated" instant instead of claiming an update in the future', () => {
    withHermesDates(({ formatLastUpdated, formatRelative }) => {
      expect(formatLastUpdated(NOW + 2 * HOUR_MS, NOW)).toBe('Updated just now');
      expect(formatLastUpdated(NOW - 2 * HOUR_MS, NOW)).toBe('Updated 2 hours ago');
      // The clamp is `formatLastUpdated`'s alone; `formatRelative` keeps its future direction.
      expect(formatRelative(NOW + 2 * HOUR_MS, NOW)).toBe('in 2 hours');
    });
  });
});
