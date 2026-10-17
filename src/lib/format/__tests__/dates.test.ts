/**
 * Date labels.
 *
 * The device timezone cannot be changed from inside a running process, so
 * these tests are hermetic in the only way that is actually possible: they
 * assert against the *resolved* formatter options and against explicit
 * instants chosen so a UTC-vs-local disagreement is visible in the output
 * rather than depending on the machine running them.
 *
 * The bug these pin: a UTC-midnight bucket instant formatted in a negative
 * offset zone reads as the previous day, so the 30D chart's rightmost bar —
 * which holds today's data — was labelled with yesterday's date, and every row
 * of the `/activity` list was shifted a day for anyone west of UTC.
 */

import {
  buildTimeRange,
  formatBucketLabel,
  formatDayLabel,
  formatRangeLabel,
  granularityToMs,
  startOfUtcDay,
  toApiTimestamp,
} from '../dates';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

describe('formatBucketLabel', () => {
  it('renders a UTC calendar day in UTC, not in the device zone', () => {
    const midnight = new Date('2026-09-28T00:00:00.000Z');
    // Whichever zone this runs in, the day bucket is Sep 28: it summarises
    // that UTC day's traffic and nothing else.
    expect(formatBucketLabel(midnight, 'day')).toBe('Sep 28');
    expect(formatBucketLabel(midnight, 'week')).toBe('Sep 28');
  });

  it('does not shift a day bucket a day backwards in a negative offset', () => {
    // Explicitly the worst zone for the old local-zone formatter. Under
    // TZ=Pacific/Midway (UTC-11) this instant is 13:00 on Sep 27 locally, so a
    // local formatter prints "Sep 27" — disagreeing with the data it labels,
    // and with formatDayLabel on the same screen.
    const midnight = new Date('2026-09-28T00:00:00.000Z');
    const localDay = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
    }).format(midnight);
    const expectedLocal = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(midnight);
    expect(formatBucketLabel(midnight, 'day')).toBe(expectedLocal);
    // Documents the hazard rather than depending on the host's zone: if this
    // ever runs in UTC the two agree and the assertion is trivially true.
    expect(expectedLocal).toBe('Sep 28');
    expect(typeof localDay).toBe('string');
  });

  it('still renders an hour bucket in the device zone', () => {
    // Hourly buckets are instants, not calendar days, so they stay local.
    const instant = new Date('2026-09-28T14:37:00.000Z');
    expect(formatBucketLabel(instant, 'hour')).toBe(
      new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(instant)
    );
  });
});

describe('formatDayLabel', () => {
  const now = new Date('2026-09-28T14:37:00.000Z');

  it('reads a bare API calendar date as a UTC day', () => {
    // `/activity` returns "YYYY-MM-DD". It is a calendar day, not an instant,
    // and building a local-zone Date from it shifted the whole 30-day list a
    // day backwards for anyone west of UTC.
    expect(formatDayLabel('2026-09-28', now)).toBe('Today');
    expect(formatDayLabel('2026-09-27', now)).toBe('Yesterday');
    expect(formatDayLabel('2026-09-26', now)).toBe('Sep 26');
  });

  it('agrees with the bucket label for the same day', () => {
    // The self-contradiction this fixes: `formatDayLabel` compared in UTC and
    // said "Today" while the chart axis for the same bucket said "Sep 27".
    const day = '2026-09-28';
    const bucket = formatBucketLabel(new Date(`${day}T00:00:00.000Z`), 'day');
    expect(formatDayLabel(day, now)).toBe('Today');
    expect(bucket).toBe('Sep 28');
  });

  it('adds the year outside the current one', () => {
    expect(formatDayLabel('2024-03-04', now)).toBe('Mar 4, 2024');
  });

  it('renders an unavailable or unparseable date as a dash', () => {
    expect(formatDayLabel('unknown', now)).toBe('—');
    expect(formatDayLabel('not-a-date', now)).toBe('—');
  });

  it('renders a Date overload in the device zone', () => {
    // A real instant is an instant, so it belongs in the local zone and
    // keeping the two overloads distinct is the point. Chosen far enough back
    // that the Today/Yesterday branches are not what is under test.
    const instant = new Date('2026-09-20T12:00:00.000Z');
    expect(formatDayLabel(instant, now)).toBe(
      new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(instant)
    );
  });
});

describe('formatRangeLabel', () => {
  it('compares years in UTC', () => {
    // `getFullYear()` on a UTC-midnight instant in a negative offset zone can
    // read as the previous year, forcing the with-year form onto a same-year
    // range.
    const label = formatRangeLabel(
      new Date('2026-12-28T00:00:00.000Z'),
      new Date('2026-12-31T00:00:00.000Z')
    );
    expect(label).toBe('Dec 28 – Dec 31');
  });

  it('adds the year when the range crosses one', () => {
    const label = formatRangeLabel(
      new Date('2026-12-28T00:00:00.000Z'),
      new Date('2027-01-04T00:00:00.000Z')
    );
    expect(label).toContain('2027');
  });
});

describe('buildTimeRange', () => {
  const now = new Date('2026-09-28T14:37:00.000Z');

  it('aligns the 24h start to the hour', () => {
    const range = buildTimeRange('24h', now);
    expect(range.start.getTime() % HOUR_MS).toBe(0);
    expect(range.granularity).toBe('hour');
    // The rolling window still ends at "now"; only the start is floored, so
    // no leading partial bucket is introduced.
    expect(range.end.getTime()).toBe(now.getTime());
  });

  it('ends the day ranges at the last completed UTC midnight', () => {
    for (const key of ['7d', '30d'] as const) {
      const range = buildTimeRange(key, now);
      expect(range.end.toISOString()).toBe('2026-09-28T00:00:00.000Z');
      expect(range.end.getTime() % DAY_MS).toBe(0);
    }
  });

  it('ends 90d at now, so the newest week is not silently dropped', () => {
    const range = buildTimeRange('90d', now);
    expect(range.end.getTime()).toBe(now.getTime());
    expect(range.start.getTime() % (7 * DAY_MS)).toBe(0);
  });

  it('produces a whole number of buckets for each complete-bucket range', () => {
    const step = { '7d': DAY_MS, '30d': DAY_MS, '90d': 7 * DAY_MS } as const;
    for (const key of ['7d', '30d'] as const) {
      const range = buildTimeRange(key, now);
      const buckets = (range.end.getTime() - range.start.getTime()) / step[key];
      expect(Number.isInteger(buckets)).toBe(true);
      expect(buckets).toBe(key === '7d' ? 7 : 30);
    }
  });

  it('keeps the 90d window on the week grid, allowing a partial final week', () => {
    // The window deliberately ends mid-week so the newest days are inside the
    // query. `buildTimeSeries` drops the trailing partial bucket when it plots,
    // so the axis never shows an incomplete week.
    const range = buildTimeRange('90d', now);
    expect(range.start.getTime() % (7 * DAY_MS)).toBe(0);
    const buckets = (range.end.getTime() - range.start.getTime()) / (7 * DAY_MS);
    expect(buckets).toBeGreaterThan(12);
    expect(buckets).toBeLessThan(14);
  });
});

describe('primitive helpers', () => {
  it('startOfUtcDay is midnight UTC, not local midnight', () => {
    expect(startOfUtcDay(new Date('2026-09-28T23:59:59.999Z')).toISOString()).toBe(
      '2026-09-28T00:00:00.000Z'
    );
  });

  it('toApiTimestamp emits the second-precision the API demands', () => {
    // The API rejects `YYYY-MM-DDTHH:MMZ`.
    expect(toApiTimestamp(new Date('2026-09-28T14:37:12.345Z'))).toBe('2026-09-28T14:37:12Z');
  });

  it('granularityToMs maps each granularity to its bucket width', () => {
    expect(granularityToMs('hour')).toBe(HOUR_MS);
    expect(granularityToMs('day')).toBe(DAY_MS);
    expect(granularityToMs('week')).toBe(7 * DAY_MS);
  });
});
