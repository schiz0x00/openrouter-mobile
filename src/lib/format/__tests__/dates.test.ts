/**
 * Date labels.
 *
 * The device timezone cannot be changed reliably from inside a running
 * process, so hermeticity comes from pinning the zone at process level instead:
 * every script in `package.json` that runs the suite (`test`, `test:watch`,
 * `test:coverage`, and the dedicated `test:dates-tz` chained into
 * `validate`) launches Jest under `TZ=Pacific/Midway` — a fixed UTC-11,
 * DST-free zone where a UTC-midnight instant reads as the previous local
 * day. Linux-only `TZ=` prefix; there is no Windows CI to break.
 *
 * The full suite was verified green under that zone before the pin was
 * widened from this file to the whole `test:coverage` run. Running this
 * file via a bare `jest` invocation in UTC or a positive-offset zone is
 * *supposed* to fail: the precondition assertions below
 * (`expect(local).not.toBe(utc)`) exist so a wrong-zone run fails loudly
 * instead of passing vacuously, when the local and UTC formatters agree
 * and a swap back to the wrong formatter would be invisible. That loud
 * failure is the point — run the suite through the `pnpm` scripts.
 *
 * The bug these pin: a UTC-midnight bucket instant formatted in a negative
 * offset zone reads as the previous day, so the 30D chart's rightmost bar —
 * which holds today's data — was labelled with yesterday's date, and every row
 * of the `/activity` list was shifted a day for anyone west of UTC.
 */

import {
  RANGE_OPTIONS,
  buildTimeRange,
  expiryState,
  formatBucketLabel,
  formatBucketReadout,
  formatCountdown,
  fillTimeBuckets,
  formatDayLabel,
  formatLastUpdated,
  formatPointRangeLabel,
  formatRangeLabel,
  formatRelative,
  formatTimestamp,
  granularityToMs,
  nextLimitReset,
  startOfUtcDay,
  toApiTimestamp,
} from '../dates';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

describe('formatBucketLabel', () => {
  it('renders a UTC calendar day in UTC, not in the device zone', () => {
    const midnight = new Date('2026-09-28T00:00:00.000Z');
    // Precondition: in the pinned zone (Pacific/Midway, UTC-11) the local
    // formatter reads this instant as Sep 27, so a regression to the local
    // formatter cannot pass. In UTC or a positive-offset zone the two agree
    // and this fails loudly rather than letting the assertions below pass
    // vacuously — run via `pnpm test:dates-tz` / `pnpm validate`.
    const localDay = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
    }).format(midnight);
    expect(localDay).not.toBe('Sep 28');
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
    // Precondition (not decoration): the local and UTC formatters must
    // actually disagree on this instant, or the assertion below cannot
    // distinguish the UTC formatter from the local one it replaced. Under
    // the pinned TZ=Pacific/Midway this instant is Sep 27 locally; in UTC
    // or any positive-offset zone the two agree and this fails loudly
    // instead of passing vacuously.
    expect(localDay).not.toBe(expectedLocal);
    expect(localDay).toBe('Sep 27');
    expect(formatBucketLabel(midnight, 'day')).toBe(expectedLocal);
    expect(expectedLocal).toBe('Sep 28');
  });

  it('still renders an hour bucket in the device zone', () => {
    // Hourly buckets are instants, not calendar days, so they stay local.
    const instant = new Date('2026-09-28T14:37:00.000Z');
    const localTime = new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    }).format(instant);
    const utcTime = new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
    }).format(instant);
    // Same precondition, mirrored: in UTC the local and UTC hour labels are
    // identical, so the hour branch could silently switch to the UTC
    // formatter and still pass. Under TZ=Pacific/Midway 14:37Z is 03:37
    // locally, and the two labels differ.
    expect(localTime).not.toBe(utcTime);
    expect(formatBucketLabel(instant, 'hour')).toBe(localTime);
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

  it('refuses an impossible calendar date instead of rolling it over', () => {
    // `2026-02-31` leniently parses to Mar 3; labelling that "Today" against
    // a Mar 3 `now` would fabricate a day the server never reported.
    expect(formatDayLabel('2026-02-31', new Date('2026-03-03T12:00:00.000Z'))).toBe('—');
    expect(formatDayLabel('2026-13-01', now)).toBe('—');
  });

  it('accepts a non-padded calendar date on the same terms as a padded one', () => {
    expect(formatDayLabel('2026-9-27', now)).toBe('Yesterday');
    expect(formatDayLabel('2026-9-28', now)).toBe('Today');
  });

  it('renders an unavailable or unparseable date as a dash', () => {
    expect(formatDayLabel('unknown', now)).toBe('—');
    expect(formatDayLabel('not-a-date', now)).toBe('—');
  });

  it('renders a Date overload in the device zone', () => {
    // A real instant is an instant, so it belongs in the local zone and
    // keeping the two overloads distinct is the point. Chosen far enough back
    // that the Today/Yesterday branches are not what is under test, and near
    // UTC midnight so the local and UTC day labels actually differ under the
    // pinned zone (02:00Z is Sep 19 in Pacific/Midway, Sep 20 in UTC) —
    // otherwise a swap to the UTC formatter would pass invisibly.
    const instant = new Date('2026-09-20T02:00:00.000Z');
    const localDay = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
    }).format(instant);
    const utcDay = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(instant);
    expect(localDay).not.toBe(utcDay);
    expect(formatDayLabel(instant, now)).toBe(localDay);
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

  it('renders a dash for an invalid bound instead of throwing', () => {
    const valid = new Date('2026-09-28T00:00:00.000Z');
    expect(formatRangeLabel(new Date(Number.NaN), valid)).toBe('—');
    expect(formatRangeLabel(valid, new Date(Number.NaN))).toBe('—');
  });
});

describe('formatPointRangeLabel', () => {
  it('labels from the plotted bucket starts, not the exclusive range end', () => {
    // The Overview off-by-one: seven daily buckets Sep 21–27 under an
    // exclusive end of Sep 28 midnight were captioned "Sep 21 – Sep 28".
    // The plotted first/last starts name the days that were actually shown.
    const first = Date.parse('2026-09-21T00:00:00.000Z');
    const last = Date.parse('2026-09-27T00:00:00.000Z');
    expect(formatPointRangeLabel(first, last)).toBe('Sep 21 – Sep 27');
    // The range end (Sep 28) through the old helper still says Sep 28: the
    // two helpers answer different questions and are not interchangeable.
    expect(formatRangeLabel(new Date(first), new Date('2026-09-28T00:00:00.000Z'))).toBe(
      'Sep 21 – Sep 28'
    );
  });

  it('accepts Dates, adds the year across one, and tolerates a reversed pair', () => {
    expect(
      formatPointRangeLabel(
        new Date('2026-12-28T00:00:00.000Z'),
        new Date('2027-01-04T00:00:00.000Z')
      )
    ).toContain('2027');
    expect(
      formatPointRangeLabel(
        Date.parse('2026-09-27T00:00:00.000Z'),
        Date.parse('2026-09-21T00:00:00.000Z')
      )
    ).toBe('Sep 21 – Sep 27');
  });

  it('renders a dash for an unusable bound', () => {
    expect(formatPointRangeLabel(Number.NaN, 0)).toBe('—');
    expect(formatPointRangeLabel(0, Number.POSITIVE_INFINITY)).toBe('—');
  });

  it('labels a week range through the last day of the final week', () => {
    // A week bucket starting Nov 26 covers through Dec 2; labelling from
    // bucket starts alone understates the plotted span by six days.
    const first = Date.parse('2026-09-03T00:00:00.000Z');
    const last = Date.parse('2026-11-26T00:00:00.000Z');
    expect(formatPointRangeLabel(first, last, 'week')).toBe('Sep 3 – Dec 2');
    // A single-week series still names the whole week, not just its start.
    expect(formatPointRangeLabel(first, first, 'week')).toBe('Sep 3 – Sep 9');
    // Day buckets are unchanged: the last start *is* the last plotted day.
    expect(formatPointRangeLabel(first, last, 'day')).toBe('Sep 3 – Nov 26');
  });

  it('renders hourly bounds in the local zone and collapses a same-local-day range', () => {
    // Hourly buckets are instants (the 24H range), and instants stay local
    // everywhere else in the app. The bounds are built from *local*
    // components, so they are the same local day in whatever zone this
    // runs in (the TZ-pinned equivalent of America/New_York: a window
    // contained in one local day, whose UTC dates can differ) — the
    // expectation is computed with a default-zone formatter, which is the
    // zone the implementation renders in.
    const localFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
    const utcFmt = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
    const first = new Date(2026, 8, 28, 2, 0);
    const last = new Date(2026, 8, 28, 22, 0);
    // Precondition: the window must straddle a UTC midnight while staying
    // inside one local day, or the collapse assertion below cannot tell a
    // local-zone implementation from a UTC one. Under TZ=Pacific/Midway,
    // 22:00 local on Sep 28 is already Sep 29 in UTC; in a UTC host the two
    // formatters agree and this fails loudly instead of passing vacuously.
    expect(utcFmt.format(last)).not.toBe(localFmt.format(last));
    expect(utcFmt.format(last)).toBe('Sep 29');
    expect(formatPointRangeLabel(first.getTime(), last.getTime(), 'hour')).toBe(
      localFmt.format(first)
    );
    // Spanning two local days renders both ends, still local.
    const nextDay = new Date(2026, 8, 29, 1, 0);
    expect(formatPointRangeLabel(first.getTime(), nextDay.getTime(), 'hour')).toBe(
      `${localFmt.format(first)} – ${localFmt.format(nextDay)}`
    );
    // Day granularity keeps the UTC formatters for the same instants.
    expect(formatPointRangeLabel(first.getTime(), last.getTime(), 'day')).toBe(
      `${utcFmt.format(first)} – ${utcFmt.format(last)}`
    );
    // The two-argument default is the historical UTC behaviour.
    expect(formatPointRangeLabel(first, last)).toBe(
      `${utcFmt.format(first)} – ${utcFmt.format(last)}`
    );
  });
});

describe('expiryState', () => {
  const now = new Date('2026-09-28T14:37:00.000Z');

  it('calls a past expiry expired', () => {
    expect(expiryState('2026-09-28T14:36:00.000Z', now)).toBe('expired');
    expect(expiryState('2020-01-01T00:00:00.000Z', now)).toBe('expired');
    // At the expiry instant itself the key is already expired.
    expect(expiryState(now.toISOString(), now)).toBe('expired');
  });

  it('calls the next 30 days soon, and the boundary day itself not soon', () => {
    expect(expiryState('2026-10-28T14:36:00.000Z', now)).toBe('soon');
    expect(expiryState('2026-10-01T00:00:00.000Z', now)).toBe('soon');
    // Exactly 30 days out is not "< 30d".
    const thirtyDaysOut = new Date(now.getTime() + 30 * 86_400_000).toISOString();
    expect(expiryState(thirtyDaysOut, now)).toBe('ok');
    expect(expiryState('2027-09-28T00:00:00.000Z', now)).toBe('ok');
  });

  it('returns null when there is no expiry to judge', () => {
    expect(expiryState(null, now)).toBeNull();
    expect(expiryState(undefined, now)).toBeNull();
    expect(expiryState('', now)).toBeNull();
    expect(expiryState('not-a-date', now)).toBeNull();
  });

  it('defaults now to the current instant for single-argument callers', () => {
    expect(expiryState('2999-01-01T00:00:00.000Z')).toBe('ok');
    expect(expiryState('2000-01-01T00:00:00.000Z')).toBe('expired');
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

  it('labels the day ranges as the completed days they actually fetch', () => {
    // 7d/30d end at today's UTC midnight: today's spend is not in the
    // window, so "Last 7 days" would claim a day that was never queried.
    expect(buildTimeRange('7d', now).label).toBe('Previous 7 completed days');
    expect(buildTimeRange('30d', now).label).toBe('Previous 30 completed days');
    expect(RANGE_OPTIONS.find((o) => o.key === '7d')?.label).toBe('Previous 7 completed days');
    expect(RANGE_OPTIONS.find((o) => o.key === '30d')?.label).toBe('Previous 30 completed days');
  });

  it('labels 90d with the span actually queried, 90–96 days by weekday', () => {
    // The start is floored to the epoch week grid, so the window is wider
    // than 90 days; the freshness suffix must state the real span.
    const range = buildTimeRange('90d', now);
    const spanDays = Math.round((range.end.getTime() - range.start.getTime()) / DAY_MS);
    expect(spanDays).toBeGreaterThanOrEqual(90);
    expect(spanDays).toBeLessThanOrEqual(96);
    expect(range.label).toBe(`Last ${spanDays} days`);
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

/**
 * The cap countdown.
 *
 * `limit_reset` arrives as an **open string** (`limitResetSchema` is
 * `z.string().nullish()`), so these tests are as much about what the helper
 * *refuses* to resolve as about the cadences it does: a wrong reset time is a
 * number about a spending control, and the one thing a countdown must never do
 * is state a boundary the server did not name.
 */
describe('nextLimitReset', () => {
  it('resolves a daily cadence to the next UTC midnight', () => {
    expect(nextLimitReset('daily', new Date('2026-09-28T14:37:12.345Z'))).toBe(
      Date.parse('2026-09-29T00:00:00.000Z')
    );
  });

  it('resolves a weekly cadence to the next UTC Monday', () => {
    // Sep 28 2026 is a Monday: standing on the boundary counts down a full
    // week rather than reporting the boundary being stood on.
    expect(nextLimitReset('weekly', new Date('2026-09-28T00:00:00.000Z'))).toBe(
      Date.parse('2026-10-05T00:00:00.000Z')
    );
    // A minute before it, the same boundary is a minute away.
    expect(nextLimitReset('weekly', new Date('2026-10-04T23:59:00.000Z'))).toBe(
      Date.parse('2026-10-05T00:00:00.000Z')
    );
  });

  it('resolves a monthly cadence to the first of the next UTC month', () => {
    expect(nextLimitReset('monthly', new Date('2026-09-28T14:37:12.345Z'))).toBe(
      Date.parse('2026-10-01T00:00:00.000Z')
    );
    expect(nextLimitReset('monthly', new Date('2026-12-31T23:00:00.000Z'))).toBe(
      Date.parse('2027-01-01T00:00:00.000Z')
    );
  });

  it('accepts an explicit instant, but only one still ahead', () => {
    const now = new Date('2026-10-19T12:00:00.000Z');
    expect(nextLimitReset('2026-11-01T00:00:00.000Z', now)).toBe(
      Date.parse('2026-11-01T00:00:00.000Z')
    );
    // A reset in the past means the key is stale: "in -2 days" is not a
    // countdown, and the caller falls back to the verbatim string.
    expect(nextLimitReset('2026-10-01T00:00:00.000Z', now)).toBeNull();
  });

  it('refuses to invent a cadence for anything else', () => {
    const now = new Date('2026-10-19T12:00:00.000Z');
    // Not one of the three documented values and not a date. The only true
    // statement about it is the string itself.
    expect(nextLimitReset('quarterly', now)).toBeNull();
    expect(nextLimitReset('', now)).toBeNull();
    expect(nextLimitReset('   ', now)).toBeNull();
    expect(nextLimitReset(null, now)).toBeNull();
    expect(nextLimitReset(undefined, now)).toBeNull();
  });

  it('tolerates the padding a user-typed value carries', () => {
    expect(nextLimitReset(' daily ', new Date('2026-09-28T14:37:12.345Z'))).toBe(
      Date.parse('2026-09-29T00:00:00.000Z')
    );
  });
});

describe('formatCountdown', () => {
  it('quantises to the largest useful unit', () => {
    expect(formatCountdown(4 * HOUR_MS + 12 * 60_000)).toBe('in 4h 12m');
    expect(formatCountdown(2 * HOUR_MS)).toBe('in 2h');
    expect(formatCountdown(45 * 60_000)).toBe('in 45 min');
    expect(formatCountdown(45_000)).toBe('in under a minute');
  });

  it('floors rather than rounds, so it never claims more time than is left', () => {
    // 59.9 minutes is 59 minutes, not an hour.
    expect(formatCountdown(59 * 60_000 + 59_000)).toBe('in 59 min');
  });

  it('switches to days past 24 hours', () => {
    expect(formatCountdown(DAY_MS)).toBe('in 1 day');
    expect(formatCountdown(8 * DAY_MS)).toBe('in 8 days');
    expect(formatCountdown(2 * DAY_MS + 5 * HOUR_MS)).toBe('in 2d 5h');
  });

  it('reports a passed boundary as now', () => {
    expect(formatCountdown(0)).toBe('now');
    expect(formatCountdown(-1000)).toBe('now');
    expect(formatCountdown(Number.NaN)).toBe('now');
  });
});

/**
 * Round-then-promote boundaries for `formatRelative`, on the native
 * `Intl.RelativeTimeFormat` engine (the Hermes fallback pins the same
 * expectations in `dates.relative.test.ts`). Each value sits one second
 * below a unit boundary, where rounding inside the smaller unit used to
 * print "60 minutes ago" / "24 hours ago" / "30 days ago".
 */
describe('formatRelative boundaries', () => {
  const now = Date.parse('2026-09-29T12:00:00.000Z');

  it('promotes at the minute/hour, hour/day and day/month boundaries', () => {
    expect(formatRelative(now - 3599_000, now)).toBe('1 hour ago');
    expect(formatRelative(now - 86_399_000, now)).toBe('yesterday');
    expect(formatRelative(now - 2_591_999_000, now)).toBe('last month');
  });

  it('promotes in the future direction too', () => {
    expect(formatRelative(now + 3599_000, now)).toBe('in 1 hour');
    expect(formatRelative(now + 86_399_000, now)).toBe('tomorrow');
    expect(formatRelative(now + 2_591_999_000, now)).toBe('next month');
  });

  it('keeps whole units whole just below the promotion point', () => {
    expect(formatRelative(now - 59 * 60_000, now)).toBe('59 minutes ago');
    expect(formatRelative(now - 23 * HOUR_MS, now)).toBe('23 hours ago');
    expect(formatRelative(now - 29 * DAY_MS, now)).toBe('29 days ago');
  });

  it('promotes to years past twelve months instead of printing 13 months', () => {
    expect(formatRelative(now - 400 * DAY_MS, now)).toBe('last year');
    expect(formatRelative(now + 400 * DAY_MS, now)).toBe('next year');
    expect(formatRelative(now - 800 * DAY_MS, now)).toBe('2 years ago');
  });
});

describe('fillTimeBuckets: stray rows before the window', () => {
  const start = new Date('2026-09-28T00:00:00.000Z');
  const end = new Date(start.getTime() + 3 * DAY_MS);

  it('drops a row more than one step before the start instead of clamping it into the first bucket', () => {
    // `bucketKey` clamps any pre-start row to the first bin; without the
    // one-step guard a stray from an earlier window dumps its full value
    // onto the first plotted point. `buildTimeSeries` guards upstream, so
    // this pins the same defence for direct callers.
    const filled = fillTimeBuckets(start, end, 'day', [
      { bucketStart: new Date(start.getTime() - 10 * DAY_MS), value: 100 },
      { bucketStart: start, value: 1 },
    ]);
    expect(filled).toHaveLength(3);
    expect(filled[0]?.value).toBe(1);
    expect(filled.reduce((sum, b) => sum + b.value, 0)).toBe(1);
  });

  it('keeps a row exactly one step before the start, and one within a step of it', () => {
    // Exactly one step before is the boundary the series layer keeps
    // (`< start - step` skips, equality lands in the first bucket): a week
    // bucket may legitimately begin before a mid-week start.
    const atStep = fillTimeBuckets(start, end, 'day', [
      { bucketStart: new Date(start.getTime() - DAY_MS), value: 5 },
    ]);
    expect(atStep[0]?.value).toBe(5);
    const withinStep = fillTimeBuckets(start, end, 'day', [
      { bucketStart: new Date(start.getTime() - HOUR_MS), value: 7 },
    ]);
    expect(withinStep[0]?.value).toBe(7);
  });

  it('applies the same one-step guard at week granularity', () => {
    const weekEnd = new Date(start.getTime() + 2 * 7 * DAY_MS);
    const filled = fillTimeBuckets(start, weekEnd, 'week', [
      { bucketStart: new Date(start.getTime() - 8 * DAY_MS), value: 100 },
      { bucketStart: new Date(start.getTime() - 7 * DAY_MS), value: 5 },
    ]);
    expect(filled[0]?.value).toBe(5);
    expect(filled.reduce((sum, b) => sum + b.value, 0)).toBe(5);
  });
});

describe('formatLastUpdated', () => {
  const now = Date.parse('2026-09-29T12:00:00.000Z');

  it('clamps a future timestamp to now instead of announcing a future update', () => {
    // Clock skew (or a server clock ahead of the device) must not render
    // "Updated in 2 hours": the label's tense is always past. The clamp is
    // here only — `formatRelative` keeps its future direction (pinned above).
    expect(formatLastUpdated(now + 2 * HOUR_MS, now)).toBe('Updated just now');
    expect(formatLastUpdated(now + 3599_000, now)).toBe('Updated just now');
    expect(formatRelative(now + 2 * HOUR_MS, now)).toBe('in 2 hours');
  });

  it('renders past timestamps as before, and nothing-loaded for an empty one', () => {
    expect(formatLastUpdated(now - 3599_000, now)).toBe('Updated 1 hour ago');
    expect(formatLastUpdated(null, now)).toBe('Not loaded yet');
    expect(formatLastUpdated(0, now)).toBe('Not loaded yet');
    expect(formatLastUpdated(undefined, now)).toBe('Not loaded yet');
  });
});

describe('formatTimestamp', () => {
  it('omits the year inside the current year and adds it outside', () => {
    const year = new Date().getFullYear();
    // Local components, so the rendered month/day are zone-independent.
    const sameYear = formatTimestamp(new Date(year, 2, 4, 15, 22));
    expect(sameYear).toContain('Mar 4');
    expect(sameYear).not.toContain(String(year));

    const nextYear = formatTimestamp(new Date(year + 1, 2, 4, 15, 22));
    expect(nextYear).toContain('Mar 4');
    expect(nextYear).toContain(String(year + 1));

    const lastYear = formatTimestamp(new Date(year - 1, 2, 4, 15, 22));
    expect(lastYear).toContain(String(year - 1));
  });

  it('renders an unusable value as a dash', () => {
    expect(formatTimestamp(null)).toBe('—');
    expect(formatTimestamp(undefined)).toBe('—');
    expect(formatTimestamp('not-a-date')).toBe('—');
  });
});

describe('invalid dates in bucket labels', () => {
  it('renders a dash instead of throwing RangeError', () => {
    const invalid = new Date(Number.NaN);
    expect(formatBucketLabel(invalid, 'hour')).toBe('—');
    expect(formatBucketLabel(invalid, 'day')).toBe('—');
    expect(formatBucketLabel(invalid, 'week')).toBe('—');
    expect(formatBucketReadout(invalid, 'hour')).toBe('—');
  });
});

describe('formatBucketReadout', () => {
  it('distinguishes the two days of a 24h window at the same clock time', () => {
    // Axis ticks stay time-only for width, but the inspected-bucket readout
    // must not announce yesterday 3 PM and today 3 PM identically.
    const yesterday = new Date(2026, 8, 28, 15, 0);
    const today = new Date(2026, 8, 29, 15, 0);
    const a = formatBucketReadout(yesterday, 'hour');
    const b = formatBucketReadout(today, 'hour');
    expect(formatBucketLabel(yesterday, 'hour')).toBe(formatBucketLabel(today, 'hour'));
    expect(a).not.toBe(b);
    expect(a).toContain('Sep 28');
    expect(b).toContain('Sep 29');
    // Day/week readouts keep the UTC bucket label.
    expect(formatBucketReadout(new Date('2026-09-28T00:00:00.000Z'), 'day')).toBe('Sep 28');
  });
});

/**
 * The formatters are constructed lazily, so loading the module must not
 * construct any `Intl.DateTimeFormat` — on a Hermes device that ICU work
 * otherwise lands on every cold start. Deleting the constructor makes an
 * eager module throw at import; a lazy one loads cleanly and the first
 * formatted call (after the global is restored) still renders.
 */
describe('lazy Intl construction', () => {
  it('loads without Intl.DateTimeFormat present', () => {
    const intl = Intl as unknown as { DateTimeFormat?: unknown };
    const original = intl.DateTimeFormat;
    const holder: { module?: typeof import('../dates') } = {};
    try {
      delete intl.DateTimeFormat;
      jest.isolateModules(() => {
        holder.module = require('../dates') as typeof import('../dates');
      });
    } finally {
      intl.DateTimeFormat = original;
    }
    if (!holder.module) throw new Error('the dates module did not load');
    expect(holder.module.formatBucketLabel(new Date('2026-09-28T00:00:00.000Z'), 'day')).toBe(
      'Sep 28'
    );
  });
});
