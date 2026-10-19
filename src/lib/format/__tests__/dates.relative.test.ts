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
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;

type DatesModule = typeof import('../dates');

/**
 * A fresh copy of the module with `Intl.RelativeTimeFormat` removed, which is
 * how Hermes looks to the code.
 *
 * The check happens at module scope, so the module has to be re-evaluated
 * after the global is patched — `jest.isolateModules` gives it its own
 * registry, and the global patch is undone afterwards so no other test sees a
 * Hermes-like `Intl`.
 */
function datesWithoutRelativeTimeFormat(): DatesModule {
  const intl = Intl as unknown as { RelativeTimeFormat?: unknown };
  const original = intl.RelativeTimeFormat;
  // A mutable holder, not a `const`: Babel's CommonJS transform freezes the
  // binding of a `const` that is assigned inside a callback.
  const holder: { module?: DatesModule } = {};
  try {
    delete intl.RelativeTimeFormat;
    jest.isolateModules(() => {
      holder.module = require('../dates') as DatesModule;
    });
  } finally {
    intl.RelativeTimeFormat = original;
  }
  if (!holder.module) throw new Error('the dates module did not load');
  return holder.module;
}

describe('formatRelative without Intl.RelativeTimeFormat', () => {
  it('does not throw on import, the way the real engine behaves', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    expect(() => formatRelative(Date.now())).not.toThrow();
  });

  it('renders recent instants as "just now"', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    const now = Date.parse('2026-09-29T12:00:00.000Z');
    expect(formatRelative(now - 30_000, now)).toBe('just now');
  });

  it('renders minutes and hours in the past', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    const now = Date.parse('2026-09-29T12:00:00.000Z');
    expect(formatRelative(now - 4 * MINUTE_MS, now)).toBe('4 minutes ago');
    expect(formatRelative(now - 2 * HOUR_MS, now)).toBe('2 hours ago');
  });

  it('renders days in the past', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    const now = Date.parse('2026-09-29T12:00:00.000Z');
    expect(formatRelative(now - 3 * DAY_MS, now)).toBe('3 days ago');
  });

  it('uses the auto wording for a single day, rather than "1 day ago"', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    const now = Date.parse('2026-09-29T12:00:00.000Z');
    expect(formatRelative(now - DAY_MS, now)).toBe('yesterday');
  });

  it('uses the auto wording for a single month, rather than "1 month ago"', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    const now = Date.parse('2026-09-29T12:00:00.000Z');
    expect(formatRelative(now - MONTH_MS, now)).toBe('last month');
  });

  it('renders months in the past', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    const now = Date.parse('2026-09-29T12:00:00.000Z');
    expect(formatRelative(now - 2 * MONTH_MS, now)).toBe('2 months ago');
  });

  it('renders an unusable value as a dash', () => {
    const { formatRelative } = datesWithoutRelativeTimeFormat();
    expect(formatRelative(null)).toBe('—');
    expect(formatRelative(undefined)).toBe('—');
    expect(formatRelative(Number.NaN)).toBe('—');
  });
});
