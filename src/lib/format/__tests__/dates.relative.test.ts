/**
 * Relative-time formatting on engines without `Intl.RelativeTimeFormat`.
 *
 * The bug these pin: `Intl.RelativeTimeFormat` is not implemented in Hermes,
 * which is the engine every real device runs. The app built it at module
 * scope, so the whole app died on launch with "undefined cannot be used as a
 * constructor" — the web build never saw it, because the browser has the API.
 *
 * The fallback has to reproduce the `numeric: 'auto'` wording the app was
 * written against, not a plainer "N units ago": `yesterday` rather than
 * `1 day ago`, `last month` rather than `1 month ago`.
 *
 * The boundary cases pin the round-then-promote cascade: the unit is chosen
 * from the *rounded* value, so 3599s is "1 hour ago", never "60 minutes ago".
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

type DatesModule = typeof import('../dates');

/**
 * Runs `fn` against a fresh copy of the module loaded with
 * `Intl.RelativeTimeFormat` removed, which is how Hermes looks to the code.
 *
 * The probe is lazy (first use), so the global has to stay patched for the
 * whole call, not just while the module loads — `jest.isolateModules` gives
 * the fresh copy its own registry, and the patch is undone afterwards so no
 * other test sees a Hermes-like `Intl`.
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
      const now = Date.parse('2026-09-29T12:00:00.000Z');
      expect(formatRelative(now - 30_000, now)).toBe('just now');
    });
  });

  it('renders minutes and hours in the past', () => {
    withHermesDates(({ formatRelative }) => {
      const now = Date.parse('2026-09-29T12:00:00.000Z');
      expect(formatRelative(now - 4 * MINUTE_MS, now)).toBe('4 minutes ago');
      expect(formatRelative(now - 2 * HOUR_MS, now)).toBe('2 hours ago');
    });
  });

  it('promotes after rounding instead of printing 60 minutes / 24 hours / 30 days', () => {
    withHermesDates(({ formatRelative }) => {
      const now = Date.parse('2026-09-29T12:00:00.000Z');
      // One second below each unit boundary: rounding inside the smaller
      // unit would read "60 minutes ago" / "24 hours ago" / "30 days ago".
      expect(formatRelative(now - 3599_000, now)).toBe('1 hour ago');
      expect(formatRelative(now - 86_399_000, now)).toBe('yesterday');
      expect(formatRelative(now - 2_591_999_000, now)).toBe('last month');
      // The same boundaries in the future direction.
      expect(formatRelative(now + 3599_000, now)).toBe('in 1 hour');
      expect(formatRelative(now + 86_399_000, now)).toBe('tomorrow');
      expect(formatRelative(now + 2_591_999_000, now)).toBe('next month');
    });
  });

  it('uses the auto wording for a single day, rather than "1 day ago"', () => {
    withHermesDates(({ formatRelative }) => {
      const now = Date.parse('2026-09-29T12:00:00.000Z');
      expect(formatRelative(now - DAY_MS, now)).toBe('yesterday');
      expect(formatRelative(now + DAY_MS, now)).toBe('tomorrow');
    });
  });

  it('renders months in the past and future', () => {
    withHermesDates(({ formatRelative }) => {
      const now = Date.parse('2026-09-29T12:00:00.000Z');
      expect(formatRelative(now - MONTH_MS, now)).toBe('last month');
      expect(formatRelative(now - 2 * MONTH_MS, now)).toBe('2 months ago');
      expect(formatRelative(now + 2 * MONTH_MS, now)).toBe('in 2 months');
    });
  });

  it('promotes to years past twelve months, in both directions', () => {
    withHermesDates(({ formatRelative }) => {
      const now = Date.parse('2026-09-29T12:00:00.000Z');
      expect(formatRelative(now - 400 * DAY_MS, now)).toBe('last year');
      expect(formatRelative(now + 400 * DAY_MS, now)).toBe('next year');
      expect(formatRelative(now - 800 * DAY_MS, now)).toBe('2 years ago');
      expect(formatRelative(now + 2 * YEAR_MS, now)).toBe('in 2 years');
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
      const now = Date.parse('2026-09-29T12:00:00.000Z');
      expect(formatLastUpdated(now + 2 * HOUR_MS, now)).toBe('Updated just now');
      expect(formatLastUpdated(now - 2 * HOUR_MS, now)).toBe('Updated 2 hours ago');
      // The clamp is `formatLastUpdated`'s alone: `formatRelative` keeps its
      // legitimate future direction.
      expect(formatRelative(now + 2 * HOUR_MS, now)).toBe('in 2 hours');
    });
  });
});
