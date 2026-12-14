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
  formatCalendarDay,
  formatCountdown,
  fillTimeBuckets,
  formatDayLabel,
  formatHourAxisLabel,
  formatLastUpdated,
  formatPointRangeLabel,
  formatRangeLabel,
  formatRelative,
  formatTimestamp,
  formatCountdownSpelled,
  formatWaitDuration,
  formatWaitDurationSpelled,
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

  it('reads a bare calendar date as a whole UTC day, not its start instant', () => {
    // `now` is Sep 28, 14:37Z. A model `expiration_date` of `2026-09-28` names
    // the whole day ("may be removed *after* Sep 28"), but as an instant it
    // parses to midnight at the *start* of Sep 28 — already past — so the
    // chip claimed "Removal date Sep 28, 2026 has passed" on Sep 28 itself.
    // Calendar-day comparison: expired only strictly before today (UTC).
    expect(expiryState('2026-09-28', now)).toBe('soon');
    expect(expiryState('2026-09-29', now)).toBe('soon');
    expect(expiryState('2026-09-27', now)).toBe('expired');
    // Trimmed, and non-padded, spellings of the same day judge the same.
    expect(expiryState(' 2026-09-28 ', now)).toBe('soon');
    expect(expiryState('2026-9-28', now)).toBe('soon');
  });

  it('applies the 30-day soon boundary in calendar days for a bare date', () => {
    // Sep 28 + 29 days is Oct 27 (soon); +30 days is Oct 28 (not yet soon) —
    // the same "< 30d" rule the instant path applies, in whole days.
    expect(expiryState('2026-10-27', now)).toBe('soon');
    expect(expiryState('2026-10-28', now)).toBe('ok');
  });

  it('returns null for an impossible bare date instead of rolling it over', () => {
    expect(expiryState('2026-02-31', now)).toBeNull();
    expect(expiryState('2026-04-31', now)).toBeNull();
    // 2026 is not a leap year, so its Feb 29 does not exist either.
    expect(expiryState('2026-02-29', now)).toBeNull();
    expect(expiryState('2026-13-01', now)).toBeNull();
  });

  it('refuses an impossible calendar prefix on a timestamp, while a real leap day still classifies', () => {
    // The timestamp form bypasses the bare-date branch and would reach the
    // lenient `Date.parse`, which rolls `2026-02-31` over to Mar 3 — the
    // guard must refuse it before that can happen.
    expect(expiryState('2026-02-31T00:00:00.000Z', now)).toBeNull();
    expect(expiryState('2026-04-31T00:00:00.000Z', now)).toBeNull();
    expect(expiryState('2026-02-29T00:00:00.000Z', now)).toBeNull();
    // 2024 *is* a leap year: Feb 29 exists and judges as an ordinary past day
    // against the Sep 2026 `now` above.
    expect(expiryState('2024-02-29', now)).toBe('expired');
    expect(expiryState('2024-02-29T00:00:00.000Z', now)).toBe('expired');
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

  it('labels 24h as the completed hours it actually fetches', () => {
    // Both callers pass the hour-floored bucket as `now`, so the queried
    // window ends at the top of the current hour and the in-progress hour's
    // spend is in no total. "Last 24 hours" claimed that hour included.
    expect(buildTimeRange('24h', now).label).toBe('Previous 24 completed hours');
    expect(RANGE_OPTIONS.find((o) => o.key === '24h')?.label).toBe('Previous 24 completed hours');
  });

  it('labels the day ranges as the completed days they actually fetch', () => {
    // 7d/30d end at today's UTC midnight: today's spend is not in the
    // window, so "Last 7 days" would claim a day that was never queried.
    expect(buildTimeRange('7d', now).label).toBe('Previous 7 completed days');
    expect(buildTimeRange('30d', now).label).toBe('Previous 30 completed days');
    expect(RANGE_OPTIONS.find((o) => o.key === '7d')?.label).toBe('Previous 7 completed days');
    expect(RANGE_OPTIONS.find((o) => o.key === '30d')?.label).toBe('Previous 30 completed days');
  });

  it('labels 90d with the span actually queried, 90–97 days by weekday', () => {
    // The start is floored to the epoch week grid, so the window is wider
    // than 90 days; the freshness suffix must state the real span. The top
    // of the range is 97, not 96: at afternoon times-of-day the floored
    // start sits a full week-grid step plus the partial day behind `now`.
    const range = buildTimeRange('90d', now);
    const spanDays = Math.round((range.end.getTime() - range.start.getTime()) / DAY_MS);
    expect(spanDays).toBeGreaterThanOrEqual(90);
    expect(spanDays).toBeLessThanOrEqual(97);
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

  it('refuses an impossible calendar date instead of rolling it over to a countdown', () => {
    // `2026-02-31` leniently parses to Mar 3 — a real future instant from a
    // January `now` — but no such day was reported, so there is no reset to
    // count down to and the caller shows the string verbatim.
    const now = new Date('2026-01-15T12:00:00.000Z');
    expect(nextLimitReset('2026-02-31', now)).toBeNull();
    expect(nextLimitReset('2026-02-31T00:00:00.000Z', now)).toBeNull();
    expect(nextLimitReset('2026-04-31', now)).toBeNull();
    expect(nextLimitReset('2026-02-29', now)).toBeNull();
  });
});

describe('formatCountdown', () => {
  it('quantises to the largest useful unit', () => {
    expect(formatCountdown(4 * HOUR_MS + 12 * 60_000)).toBe('in 4h 12m');
    expect(formatCountdown(2 * HOUR_MS)).toBe('in 2h');
    expect(formatCountdown(45 * 60_000)).toBe('in 45m');
    expect(formatCountdown(45_000)).toBe('in under a minute');
  });

  it('floors rather than rounds, so it never claims more time than is left', () => {
    // 59.9 minutes is 59 minutes, not an hour.
    expect(formatCountdown(59 * 60_000 + 59_000)).toBe('in 59m');
  });

  it('switches to days past 24 hours', () => {
    expect(formatCountdown(DAY_MS)).toBe('in 1d');
    expect(formatCountdown(8 * DAY_MS)).toBe('in 8d');
    expect(formatCountdown(2 * DAY_MS + 5 * HOUR_MS)).toBe('in 2d 5h');
  });

  it('uses one compact unit system at every scale, so a countdown never changes dialect', () => {
    // The old cascade spelled some bands out (`45 min`, `1 day`, `21 days`)
    // and abbreviated others (`2h 05m`, `3d 1h`): one reset caption flipped
    // between spelled and compact units purely as the boundary approached.
    // Minutes stay zero-padded whenever hours are shown (`05m`, not `5m`).
    expect(formatCountdown(45 * 60_000)).toBe('in 45m');
    expect(formatCountdown(2 * HOUR_MS + 5 * 60_000)).toBe('in 2h 05m');
    expect(formatCountdown(DAY_MS + HOUR_MS)).toBe('in 1d 1h');
    expect(formatCountdown(3 * DAY_MS + HOUR_MS)).toBe('in 3d 1h');
    expect(formatCountdown(21 * DAY_MS)).toBe('in 21d');
  });

  it('reports a passed boundary as now', () => {
    expect(formatCountdown(0)).toBe('now');
    expect(formatCountdown(-1000)).toBe('now');
    expect(formatCountdown(Number.NaN)).toBe('now');
  });
});

describe('formatWaitDuration', () => {
  it('spells exact ceiling seconds under a minute', () => {
    expect(formatWaitDuration(1_000)).toBe('1 second');
    expect(formatWaitDuration(45_000)).toBe('45 seconds');
    // Exact, not floored: a part-second remainder still counts as waiting
    // that second, so 45.001s is 46 seconds.
    expect(formatWaitDuration(45_001)).toBe('46 seconds');
  });

  it('promotes a fractional 59.x seconds to "1m" (ceil-seconds-first)', () => {
    // 59_001ms floors to 59s under the old body yet is a full minute's
    // wait; ceiled seconds reach 60 and promote instead of printing
    // "60 seconds".
    expect(formatWaitDuration(59_001)).toBe('1m');
    expect(formatWaitDuration(59_999)).toBe('1m');
  });

  it('ceils to whole minutes at/above a minute instead of flooring like formatCountdown', () => {
    expect(formatWaitDuration(60_000)).toBe('1m');
    // 90s floored would read "1m" and invite a retry 30s early; the wait
    // dialect rounds up to the next whole minute ("2m").
    expect(formatWaitDuration(90_000)).toBe('2m');
    expect(formatWaitDuration(61_000)).toBe('2m');
  });

  it('keeps the compact countdown dialect (no leading "in") at every scale', () => {
    expect(formatWaitDuration(3_600_000)).toBe('1h');
    expect(formatWaitDuration(5_400_000)).toBe('1h 30m');
    expect(formatWaitDuration(DAY_MS)).toBe('1d');
  });
});

describe('spelled wait/countdown forms (screen-reader dialects)', () => {
  it('formatWaitDurationSpelled never understates, with units spelled out', () => {
    expect(formatWaitDurationSpelled(1_000)).toBe('1 second');
    expect(formatWaitDurationSpelled(45_001)).toBe('46 seconds');
    expect(formatWaitDurationSpelled(90_000)).toBe('2 minutes');
    expect(formatWaitDurationSpelled(3_600_000)).toBe('1 hour');
    expect(formatWaitDurationSpelled(5_400_000)).toBe('1 hour 30 minutes');
    expect(formatWaitDurationSpelled(DAY_MS)).toBe('1 day');
  });

  it('formatCountdownSpelled floors like the compact countdown, unpadded', () => {
    expect(formatCountdownSpelled(59_999)).toBe('in under a minute');
    expect(formatCountdownSpelled(3_900_000)).toBe('in 1 hour 5 minutes');
    expect(formatCountdownSpelled(DAY_MS)).toBe('in 1 day');
    expect(formatCountdownSpelled(0)).toBe('now');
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

  it('saturates a bucket at Number.MAX_VALUE instead of overflowing to Infinity', () => {
    const filled = fillTimeBuckets(start, end, 'day', [
      { bucketStart: start, value: 1e308 },
      { bucketStart: start, value: 1e308 },
    ]);
    expect(filled[0]?.value).toBe(Number.MAX_VALUE);
  });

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

  it('drops a row exactly one step before the start, and keeps one within a step of it', () => {
    // Exactly one step before belongs to the bucket `[start - step, start)`,
    // which ends at the window start and contains no window time: a
    // containing bucket must satisfy `t + step > start`. The strict `<`
    // guard let it through and `bucketKey` clamped the previous period's
    // value into the first plotted bucket. One millisecond inside the step
    // still legitimately clamps.
    const atStep = fillTimeBuckets(start, end, 'day', [
      { bucketStart: new Date(start.getTime() - DAY_MS), value: 5 },
    ]);
    expect(atStep[0]?.value).toBe(0);
    expect(atStep.reduce((sum, b) => sum + b.value, 0)).toBe(0);
    const withinStep = fillTimeBuckets(start, end, 'day', [
      { bucketStart: new Date(start.getTime() - HOUR_MS), value: 7 },
    ]);
    expect(withinStep[0]?.value).toBe(7);
    const justInside = fillTimeBuckets(start, end, 'day', [
      { bucketStart: new Date(start.getTime() - DAY_MS + 1), value: 9 },
    ]);
    expect(justInside[0]?.value).toBe(9);
  });

  it('applies the same one-step guard at week granularity', () => {
    const weekEnd = new Date(start.getTime() + 2 * 7 * DAY_MS);
    const filled = fillTimeBuckets(start, weekEnd, 'week', [
      { bucketStart: new Date(start.getTime() - 8 * DAY_MS), value: 100 },
      // Exactly one week step before: its bucket `[start - 7d, start)` ends
      // at the window start and contains no window time, so it drops too.
      { bucketStart: new Date(start.getTime() - 7 * DAY_MS), value: 50 },
      // Within one step (a mid-week start's containing week): kept.
      { bucketStart: new Date(start.getTime() - 6 * DAY_MS), value: 5 },
    ]);
    expect(filled[0]?.value).toBe(5);
    expect(filled.reduce((sum, b) => sum + b.value, 0)).toBe(5);
  });

  it('carries `reported` through: true when any row in the bucket reported, false when absent', () => {
    // Direct callers (and tests) must be able to tell a reported 0 from a
    // bucket nobody reported in — the same distinction `buildTimeSeries`
    // recomputes for its own points. Absent buckets emit `reported: false`,
    // as do buckets whose only rows were unreported or pre-flag.
    const filled = fillTimeBuckets(start, end, 'day', [
      { bucketStart: start, value: 0, reported: true },
      { bucketStart: new Date(start.getTime() + DAY_MS), value: 3, reported: false },
      { bucketStart: new Date(start.getTime() + 2 * DAY_MS), value: 4 },
    ]);
    expect(filled.map((b) => b.reported)).toEqual([true, false, false]);
    expect(filled.map((b) => b.value)).toEqual([0, 3, 4]);
  });

  it('marks a bucket reported when any of its rows reported, and absent buckets unreported', () => {
    const filled = fillTimeBuckets(start, end, 'day', [
      { bucketStart: start, value: 1, reported: false },
      { bucketStart: new Date(start.getTime() + HOUR_MS), value: 2, reported: true },
    ]);
    expect(filled[0]?.reported).toBe(true);
    expect(filled[0]?.value).toBe(3);
    // Buckets with no rows at all are unreported, never silently reported.
    expect(filled[1]?.reported).toBe(false);
    expect(filled[2]?.reported).toBe(false);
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

  it('tracks the year across local New Year instead of freezing the first year seen', () => {
    // The current year is cached (no fresh `Date` per call), so the cache
    // must expire at local Jan 1 of next year: a year first read in 2026
    // must not keep omitting the year for a 2027 instant once 2027 arrives.
    // `isolateModules` gives this test its own module-scoped cache, so the
    // advanced clock cannot poison the shared import for later suites.
    const holder: { module?: typeof import('../dates') } = {};
    jest.isolateModules(() => {
      holder.module = require('../dates') as typeof import('../dates');
    });
    if (!holder.module) throw new Error('the dates module did not load');
    const fresh = holder.module;

    const nowSpy = jest.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(new Date(2026, 5, 15, 12).getTime());
      expect(fresh.formatTimestamp(new Date(2026, 2, 4, 15, 22))).not.toContain('2026');
      expect(fresh.formatTimestamp(new Date(2027, 2, 4, 15, 22))).toContain('2027');

      // Exactly at the expiry — local Jan 1, 2027 — the year is recomputed.
      nowSpy.mockReturnValue(new Date(2027, 0, 1).getTime());
      expect(fresh.formatTimestamp(new Date(2027, 2, 4, 15, 22))).not.toContain('2027');
      expect(fresh.formatTimestamp(new Date(2026, 2, 4, 15, 22))).toContain('2026');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('renders an unusable value as a dash', () => {
    expect(formatTimestamp(null)).toBe('—');
    expect(formatTimestamp(undefined)).toBe('—');
    expect(formatTimestamp('not-a-date')).toBe('—');
  });

  it('refuses an impossible calendar prefix and trailing garbage instead of rolling over', () => {
    // Mirrors the sibling impossible-date suites (formatDayLabel/expiryState/
    // formatCalendarDay): `2026-02-31` must not roll to Mar 3, a non-leap
    // `2026-02-29` must not read as Feb 28/Mar 1, and `2026-09-28junk` must
    // not parse leniently to an unrelated instant. Engine-dependent garbage
    // in a detail row is worse than a dash.
    expect(formatTimestamp('2026-02-31T10:00:00.000Z')).toBe('—');
    expect(formatTimestamp('2026-04-31T00:00:00.000Z')).toBe('—');
    expect(formatTimestamp('2026-02-29T00:00:00.000Z')).toBe('—');
    expect(formatTimestamp('2026-02-31')).toBe('—');
    expect(formatTimestamp('2026-09-28junk')).toBe('—');
    // Positive controls: a real leap day and an ordinary timestamp still
    // render, and non-string inputs (already instants) are untouched.
    expect(formatTimestamp('2024-02-29T00:00:00.000Z')).not.toBe('—');
    expect(formatTimestamp('2026-09-28T14:37:00.000Z')).not.toBe('—');
    expect(formatTimestamp(Date.UTC(2026, 8, 28, 14, 37))).not.toBe('—');
    expect(formatTimestamp(new Date(2026, 8, 28, 14, 37))).not.toBe('—');
  });

  it('appends the short UTC offset only when timeZoneName is asked for', () => {
    // Default detail rows stay offset-free; the hourly readout/peak paths
    // opt in so a repeated fall-back hour (`1:00 AM` twice) differs.
    const instant = new Date(2026, 10, 1, 1, 0);
    expect(formatTimestamp(instant)).not.toMatch(/GMT[+-]\d/);
    expect(formatTimestamp(instant, { timeZoneName: true })).toMatch(/GMT[+-]\d/);
    expect(formatTimestamp(instant, { timeZoneName: true })).not.toBe(formatTimestamp(instant));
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
    // Day readouts keep the UTC bucket label, yearless inside the current
    // UTC year. The bucket year is derived from the clock so the pin holds
    // in whatever year the suite runs.
    const utcYear = new Date().getUTCFullYear();
    expect(formatBucketReadout(new Date(`${utcYear}-09-28T00:00:00.000Z`), 'day')).toBe('Sep 28');
  });

  it('names a week readout as the week it totals, not as one day', () => {
    // The 90D scrub readout/announce presented a 7-day total over a bare
    // bucket-start date (`Sep 28` over $1,234), reading as one day's figure.
    // The peak captions already said `week of Sep 28`; the readout agrees.
    const utcYear = new Date().getUTCFullYear();
    expect(formatBucketReadout(new Date(`${utcYear}-09-28T00:00:00.000Z`), 'week')).toBe(
      'week of Sep 28'
    );
  });

  it('adds the year to day/week readouts outside the current UTC year, and not inside it', () => {
    // A January 30D/90D window contains prior-December buckets: yearless,
    // `Dec 30` reads as the *coming* December. The single-bucket readout
    // (and the peak captions routed through it) must name the year, while
    // the axis label (`formatBucketLabel`) stays yearless for width.
    const utcYear = new Date().getUTCFullYear();
    const priorDecember = new Date(`${utcYear - 1}-12-30T00:00:00.000Z`);
    expect(formatBucketReadout(priorDecember, 'day')).toBe(`Dec 30, ${utcYear - 1}`);
    expect(formatBucketReadout(new Date(`${utcYear - 1}-12-28T00:00:00.000Z`), 'week')).toBe(
      `week of Dec 28, ${utcYear - 1}`
    );
    // Inside the current UTC year nothing changes.
    expect(formatBucketReadout(new Date(`${utcYear}-12-30T00:00:00.000Z`), 'day')).toBe('Dec 30');
    // The axis label for the same prior-year bucket is unchanged.
    expect(formatBucketLabel(priorDecember, 'day')).toBe('Dec 30');
  });

  it('tracks the UTC year across Jan 1 (UTC) instead of freezing the first year seen', () => {
    // The current-UTC-year cache must expire at UTC Jan 1, like the
    // local-year cache `formatTimestamp` uses must expire at local Jan 1:
    // a readout first computed in 2026 must not keep omitting the year for
    // a Dec 2026 bucket once 2027 (UTC) has arrived. `isolateModules`
    // gives this test its own module-scoped cache, so the mocked clock
    // cannot poison the shared import for later suites.
    const holder: { module?: typeof import('../dates') } = {};
    jest.isolateModules(() => {
      holder.module = require('../dates') as typeof import('../dates');
    });
    if (!holder.module) throw new Error('the dates module did not load');
    const fresh = holder.module;

    const nowSpy = jest.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(Date.UTC(2026, 5, 15, 12));
      expect(fresh.formatBucketReadout(new Date(Date.UTC(2026, 11, 30)), 'day')).toBe('Dec 30');
      expect(fresh.formatBucketReadout(new Date(Date.UTC(2025, 11, 30)), 'day')).toBe(
        'Dec 30, 2025'
      );

      // Exactly at the expiry — Jan 1, 2027 UTC — the year is recomputed.
      // 00:30 UTC is still Dec 31, 2026 in the pinned test zone
      // (Pacific/Midway, UTC-11), so a *local*-year comparison would still
      // omit the year here; the UTC comparison must not.
      nowSpy.mockReturnValue(Date.UTC(2027, 0, 1, 0, 30));
      expect(fresh.formatBucketReadout(new Date(Date.UTC(2026, 11, 31)), 'day')).toBe(
        'Dec 31, 2026'
      );
      expect(fresh.formatBucketReadout(new Date(Date.UTC(2027, 0, 1)), 'day')).toBe('Jan 1');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('carries the UTC offset so the repeated fall-back hour announces distinctly', () => {
    // Premise, pinned in an explicit zone (the device zone cannot be switched
    // inside a running process): on 2026-11-01 in America/New_York the
    // fall-back repeats 1 AM — 05:00Z (EDT) and 06:00Z (EST) format
    // identically without a zone name, and differently with `shortOffset`.
    const nyPlain = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'America/New_York',
    });
    const nyOffset = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'America/New_York',
      timeZoneName: 'shortOffset',
    });
    const edt = new Date('2026-11-01T05:00:00.000Z');
    const est = new Date('2026-11-01T06:00:00.000Z');
    expect(nyPlain.format(edt)).toBe(nyPlain.format(est));
    expect(nyOffset.format(edt)).not.toBe(nyOffset.format(est));
    // The readout path uses that same offset variant in the device zone, so
    // dropping `timeZoneName` from it fails here in any zone: the readout
    // differs from the plain timestamp and carries an offset designator.
    const readout = formatBucketReadout(edt, 'hour');
    expect(readout).not.toBe(formatTimestamp(edt));
    expect(readout).toMatch(/GMT[+-]\d/);
  });
});

describe('formatHourAxisLabel', () => {
  it('appends the offset only when another tick shares the local hour label', () => {
    // Hermetic stand-in for the fall-back pair: the same clock time on two
    // days is the same collision (identical axis labels, distinct instants)
    // without needing a DST zone in the pinned test process.
    const a = new Date(2026, 8, 28, 15, 0);
    const sameClockNextDay = new Date(2026, 8, 29, 15, 0);
    const otherHour = new Date(2026, 8, 28, 16, 0);
    expect(formatBucketLabel(a, 'hour')).toBe(formatBucketLabel(sameClockNextDay, 'hour'));
    // No collision in the tick set: the tick is unchanged (axis width).
    expect(formatHourAxisLabel(a, [a, otherHour])).toBe(formatBucketLabel(a, 'hour'));
    // Collision present: both ticks gain the offset and stop agreeing.
    const disambiguated = formatHourAxisLabel(a, [a, sameClockNextDay, otherHour]);
    expect(disambiguated).toMatch(/GMT[+-]\d/);
    expect(disambiguated).not.toBe(formatBucketLabel(a, 'hour'));
    expect(formatHourAxisLabel(new Date(Number.NaN), [a])).toBe('—');
  });
});

describe('formatCalendarDay', () => {
  it('renders a bare date and a Date as an explicit UTC calendar day', () => {
    expect(formatCalendarDay('2026-09-28')).toBe('Sep 28, 2026');
    expect(formatCalendarDay(new Date('2026-09-28T00:00:00.000Z'))).toBe('Sep 28, 2026');
    // A full timestamp still names its UTC day (the `T` suffix is allowed).
    expect(formatCalendarDay('2026-09-28T14:37:00.000Z')).toBe('Sep 28, 2026');
  });

  it('renders a dash instead of throwing on an Invalid Date', () => {
    // An Invalid Date object is truthy: guarding only `!date` reached the
    // formatter and threw RangeError — every sibling formatter dashes.
    const invalid = new Date(Number.NaN);
    expect(() => formatCalendarDay(invalid)).not.toThrow();
    expect(formatCalendarDay(invalid)).toBe('—');
  });

  it('refuses an impossible date and trailing garbage instead of guessing a day', () => {
    // `2026-02-31` must not roll over to Mar 3, and `2026-09-28junk` must not
    // match its `2026-09-28` prefix (nor fall through to Date.parse's lenient
    // unrelated-instant reading of it).
    expect(formatCalendarDay('2026-02-31')).toBe('—');
    expect(formatCalendarDay('2026-09-28junk')).toBe('—');
    // The same anchored parse backs formatDayLabel's string path.
    expect(formatDayLabel('2026-09-28junk', new Date('2026-09-28T14:37:00.000Z'))).toBe('—');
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
