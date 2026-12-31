import type { ApiKey } from '../../api/schemas';
import { selectKeysToWatch, sortByTodaySpend, todaySpend } from '../keyWatch';

const DAY_START = Date.parse('2026-03-10T00:00:00Z');
const TIMES = { readAtMs: DAY_START + 3_600_000, utcDayStartMs: DAY_START };

function key(name: string, overrides: Record<string, unknown> = {}): ApiKey {
  return {
    hash: name,
    name,
    limit: null,
    limit_remaining: null,
    usage_daily: 0,
    disabled: false,
    expires_at: null,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  } as unknown as ApiKey;
}

const names = (keys: ApiKey[]) => selectKeysToWatch(keys, TIMES).rows.map((row) => row.key.name);

describe('todaySpend', () => {
  it('knows a zero, and not a missing or non-finite figure', () => {
    expect(todaySpend({ usage_daily: 0 }, TIMES)).toBe(0);
    expect(todaySpend({ usage_daily: null }, TIMES)).toBeNull();
    expect(todaySpend({ usage_daily: Number.NaN }, TIMES)).toBeNull();
  });

  it('does not call a figure read on the previous UTC day today', () => {
    const times = { readAtMs: DAY_START - 1, utcDayStartMs: DAY_START };
    expect(todaySpend({ usage_daily: 4 }, times)).toBeNull();
    const watch = selectKeysToWatch([key('a', { usage_daily: 4 })], times);
    expect(watch.rows).toHaveLength(0);
    expect(watch.hasUnknown).toBe(true);
  });
});

describe('selectKeysToWatch', () => {
  it('counts exactly 75% used as near the cap, including with float noise', () => {
    expect(names([key('at', { limit: 100, limit_remaining: 25 })])).toEqual(['at']);
    expect(names([key('noisy', { limit: 1.2, limit_remaining: 0.3 })])).toEqual(['noisy']);
    expect(names([key('under', { limit: 100, limit_remaining: 25.01 })])).toEqual([]);
  });

  it('orders near-cap keys by fraction, then spenders, showing three and counting the rest', () => {
    const watch = selectKeysToWatch(
      [
        key('small', { usage_daily: 1 }),
        key('nearer', { limit: 10, limit_remaining: 2 }),
        key('big', { usage_daily: 9 }),
        key('full', { limit: 10, limit_remaining: 0, usage_daily: 3 }),
        key('refund', { usage_daily: -2 }),
      ],
      TIMES
    );
    expect(watch.rows.map((row) => row.key.name)).toEqual(['full', 'nearer', 'big']);
    expect(watch.moreCount).toBe(1);
    expect(watch.hasUnknown).toBe(false);
  });

  it('breaks ties oldest first', () => {
    expect(
      names([
        key('newer', { usage_daily: 1, created_at: '2026-02-01T00:00:00Z' }),
        key('older', { usage_daily: 1 }),
      ])
    ).toEqual(['older', 'newer']);
  });

  it('leaves out disabled keys and keys expired when the list was read', () => {
    const watch = selectKeysToWatch(
      [
        key('off', { usage_daily: 1, disabled: true }),
        key('gone', { usage_daily: 1, expires_at: '2026-03-10T00:30:00Z' }),
        key('later', { usage_daily: 1, expires_at: '2026-03-10T02:00:00Z' }),
      ],
      TIMES
    );
    expect(watch.rows.map((row) => row.key.name)).toEqual(['later']);
    expect(watch.eligibleCount).toBe(1);
  });

  it('never calls a key near its cap from lifetime usage, and flags what is unknown', () => {
    const watch = selectKeysToWatch([key('a', { limit: 10, usage: 100 })], TIMES);
    expect(watch.rows).toHaveLength(0);
    expect(watch.hasUnknown).toBe(true);
    // An uncapped key has no remaining amount to miss.
    expect(selectKeysToWatch([key('b', { limit: 0 })], TIMES).hasUnknown).toBe(false);
  });

  it('clamps the remaining amount to the cap', () => {
    const watch = selectKeysToWatch(
      [
        key('over', { limit: 10, limit_remaining: -3 }),
        key('topped', { limit: 10, limit_remaining: 30, usage_daily: 1 }),
      ],
      TIMES
    );
    expect(watch.rows.map((row) => [row.remaining, row.usedFraction, row.nearCap])).toEqual([
      [0, 1, true],
      [10, 0, false],
    ]);
  });

  it('does not mutate its input', () => {
    const keys = [
      key('b', { usage_daily: 1, created_at: '2026-02-01T00:00:00Z' }),
      key('a', { usage_daily: 2 }),
    ];
    const before = JSON.stringify(keys);
    selectKeysToWatch(keys, TIMES);
    sortByTodaySpend(keys, TIMES);
    expect(JSON.stringify(keys)).toBe(before);
  });
});

describe('sortByTodaySpend', () => {
  it('puts the biggest spend first and unknown last, ties oldest first', () => {
    const sorted = sortByTodaySpend(
      [
        key('unknown', { usage_daily: null }),
        key('refund', { usage_daily: -1 }),
        key('zero-new', { created_at: '2026-02-01T00:00:00Z' }),
        key('zero-old'),
        key('top', { usage_daily: 5 }),
      ],
      TIMES
    );
    expect(sorted.map((entry) => entry.name)).toEqual([
      'top',
      'zero-old',
      'zero-new',
      'refund',
      'unknown',
    ]);
  });
});
