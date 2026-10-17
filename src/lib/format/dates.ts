/**
 * Date and time-range formatting, and the app's canonical range vocabulary.
 *
 * The OpenRouter API works in UTC: `/activity` covers "the last 30 *completed*
 * UTC days" and `/analytics/query` takes ISO-8601 UTC with mandatory seconds
 * (`YYYY-MM-DDTHH:MM:SSZ` — minute precision is rejected). Every range in the
 * app is therefore defined in UTC and only *rendered* in the device's zone, so
 * a user in UTC+13 and a user in UTC-11 are looking at the same buckets.
 */

export type RangeKey = '24h' | '7d' | '30d' | '90d';

export interface TimeRange {
  key: RangeKey;
  /** Inclusive start, UTC. */
  start: Date;
  /** Exclusive end, UTC (i.e. "now", floored for completed-day ranges). */
  end: Date;
  /** Bucket width the query should use. */
  granularity: 'hour' | 'day' | 'week';
  label: string;
  shortLabel: string;
}

export const RANGE_OPTIONS: readonly { key: RangeKey; label: string; shortLabel: string }[] = [
  { key: '24h', label: 'Last 24 hours', shortLabel: '24H' },
  { key: '7d', label: 'Last 7 days', shortLabel: '7D' },
  { key: '30d', label: 'Last 30 days', shortLabel: '30D' },
  { key: '90d', label: 'Last 90 days', shortLabel: '90D' },
];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Formats an instant for the `/analytics/query` `time_range` object.
 * Seconds are mandatory; the API rejects `YYYY-MM-DDTHH:MMZ`.
 */
export function toApiTimestamp(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** Midnight UTC on the day containing `date`. */
export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** The most recent *completed* UTC day. `/activity` never includes today. */
export function lastCompletedUtcDay(now: Date = new Date()): Date {
  return new Date(startOfUtcDay(now).getTime() - DAY_MS);
}

/**
 * Builds a range ending at `now`.
 *
 * Both ends sit on the same bucket grid `fillTimeBuckets` walks. That matters
 * more than it looks: if the requested window is not grid-aligned, the leading
 * (or trailing) bucket is partial, and the *lookup* misses — the chart shows
 * `$0.00` on an account with a full day of traffic. `24h` is a rolling window
 * by design, so its start is floored to the hour; the day and week ranges are
 * floored to whole days and whole (epoch-anchored) weeks, and their end is
 * floored to the start of the current bucket so the in-progress period is
 * neither queried nor plotted. `buildTimeSeries` trims any remaining trailing
 * partial bucket as a second line of defence.
 */
const RANGE_META: Record<RangeKey, { label: string; shortLabel: string }> = RANGE_OPTIONS.reduce(
  (acc, option) => {
    acc[option.key] = { label: option.label, shortLabel: option.shortLabel };
    return acc;
  },
  {} as Record<RangeKey, { label: string; shortLabel: string }>
);

/** Snaps an instant down to the bucket grid `fillTimeBuckets` uses. */
function floorToStep(date: Date, step: number): Date {
  return new Date(Math.floor(date.getTime() / step) * step);
}

export function buildTimeRange(key: RangeKey, now: Date = new Date()): TimeRange {
  const end = new Date(now);

  switch (key) {
    case '24h':
      return {
        key,
        start: floorToStep(new Date(end.getTime() - DAY_MS), HOUR_MS),
        end,
        granularity: 'hour',
        ...RANGE_META['24h'],
      };
    case '7d':
      return {
        key,
        start: startOfUtcDay(new Date(end.getTime() - 7 * DAY_MS)),
        // The in-progress UTC day is neither queried nor plotted: it would be a
        // bar for a day that has not finished, and it cannot be compared with
        // the six complete days beside it.
        end: startOfUtcDay(now),
        granularity: 'day',
        ...RANGE_META['7d'],
      };
    case '30d':
      return {
        key,
        start: startOfUtcDay(new Date(end.getTime() - 30 * DAY_MS)),
        end: startOfUtcDay(now),
        granularity: 'day',
        ...RANGE_META['30d'],
      };
    case '90d':
      return {
        key,
        start: floorToStep(new Date(end.getTime() - 90 * DAY_MS), 7 * DAY_MS),
        // The end stays on **now**, not on the start of the current week.
        // Flooring it dropped up to six days of real spend off the right-hand
        // edge — `buildTimeSeries` only emits whole buckets inside the window,
        // so a Sunday reading asked for 90 days and plotted 84, with nothing
        // saying the newest week was missing. `buildTimeSeries` already trims
        // the trailing partial bucket on the basis of *time*, which is the one
        // place a partial week belongs: off the chart, not off the query.
        end: new Date(now),
        granularity: 'week',
        ...RANGE_META['90d'],
      };
  }
}

/** Bucket width in milliseconds for a granularity. */
export function granularityToMs(granularity: TimeRange['granularity']): number {
  switch (granularity) {
    case 'hour':
      return HOUR_MS;
    case 'day':
      return DAY_MS;
    case 'week':
      return 7 * DAY_MS;
  }
}

/**
 * Zero-fills a sparse time series across the whole range, so a day with no
 * traffic plots as zero rather than being skipped — a gap and a zero are
 * different facts, and only the second one is true here.
 *
 * Rows are snapped to the *range start*'s grid, and the output grid walks from
 * that same start. Anchoring both to `start` rather than to the Unix epoch is
 * what guarantees the two sequences are identical: epoch-anchored day and week
 * steps land on boundaries the emit grid never visits, and every non-zero value
 * silently drops out.
 */
export function fillTimeBuckets(
  start: Date,
  end: Date,
  granularity: TimeRange['granularity'],
  rows: readonly { bucketStart: Date; value: number }[]
): { bucketStart: Date; value: number }[] {
  const step = granularityToMs(granularity);
  const startMs = start.getTime();
  const endMs = end.getTime();
  const byBucket = new Map<number, number>();
  for (const row of rows) {
    // Clamped at 0: a server bucket that begins slightly before the requested
    // start belongs in the first bucket, not in the bin.
    const k = Math.max(0, Math.floor((row.bucketStart.getTime() - startMs) / step));
    const key = startMs + k * step;
    byBucket.set(key, (byBucket.get(key) ?? 0) + row.value);
  }

  const out: { bucketStart: Date; value: number }[] = [];
  for (let t = startMs; t < endMs; t += step) {
    out.push({ bucketStart: new Date(t), value: byBucket.get(t) ?? 0 });
  }
  return out;
}

const TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const FULL_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/**
 * Calendar-day formatters, pinned to UTC.
 *
 * Every day and week in this app is a *UTC calendar day*, not an instant: the
 * bucket starting at `2026-09-28T00:00:00Z` holds that day's whole traffic.
 * Formatting it in a `UTC-11` device's zone yields "Sep 27", so the axis label
 * contradicts the data it labels — and contradicts `formatDayLabel` on the same
 * screen, which already compares in UTC. Instants (hourly buckets, a
 * generation's `created_at`) stay on the local-zone formatters above, because
 * those genuinely are moments.
 */
const UTC_DAY_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});
const UTC_DAY_YEAR_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});
const LOCAL_DAY_FMT = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const LOCAL_DAY_YEAR_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

/** Axis label for a bucket, at a granularity-appropriate precision. */
export function formatBucketLabel(date: Date, granularity: TimeRange['granularity']): string {
  switch (granularity) {
    case 'hour':
      return TIME_FMT.format(date);
    case 'day':
    case 'week':
      return UTC_DAY_FMT.format(date);
  }
}

/** Full, unambiguous label for a detail row. */
export function formatTimestamp(value: string | number | Date | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return FULL_FMT.format(date);
}

/**
 * `Today`, `Yesterday`, `Mar 4`, or `Mar 4, 2024` if outside this year.
 *
 * The two overloads are not interchangeable. A **string** is a calendar date
 * from the API (`"2026-09-27"`, from the `/activity` rollup): it is anchored to
 * UTC midnight and rendered in UTC, because building a local-zone `Date` from
 * it and formatting that shifted every row of the 30-day list one day
 * backwards for anyone west of UTC. A **Date** is an instant and is rendered,
 * and compared, in the device's zone.
 */
export function formatDayLabel(value: string | Date, now: Date = new Date()): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '—';
    const localToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (value.toDateString() === localToday.toDateString()) return 'Today';
    if (value.toDateString() === new Date(localToday.getTime() - DAY_MS).toDateString()) {
      return 'Yesterday';
    }
    return value.getFullYear() === localToday.getFullYear()
      ? LOCAL_DAY_FMT.format(value)
      : LOCAL_DAY_YEAR_FMT.format(value);
  }

  if (value === 'unknown') return '—';
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return '—';
  const today = startOfUtcDay(now);
  if (date.getTime() === today.getTime()) return 'Today';
  if (date.getTime() === today.getTime() - DAY_MS) return 'Yesterday';
  return date.getUTCFullYear() === today.getUTCFullYear()
    ? UTC_DAY_FMT.format(date)
    : UTC_DAY_YEAR_FMT.format(date);
}

const RELATIVE_FMT = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/** `just now`, `4 min ago`, `2 h ago`, `3 d ago`. */
export function formatRelative(value: number | null | undefined, now: number = Date.now()): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const deltaSeconds = Math.round((value - now) / 1000);
  const abs = Math.abs(deltaSeconds);
  if (abs < 45) return 'just now';
  if (abs < 3600) return RELATIVE_FMT.format(Math.round(deltaSeconds / 60), 'minute');
  if (abs < 86_400) return RELATIVE_FMT.format(Math.round(deltaSeconds / 3600), 'hour');
  if (abs < 2_592_000) return RELATIVE_FMT.format(Math.round(deltaSeconds / 86_400), 'day');
  return RELATIVE_FMT.format(Math.round(deltaSeconds / 2_592_000), 'month');
}

/** `4 min ago` — the standard "data is from" line under a screen title. */
export function formatLastUpdated(
  timestamp: number | null | undefined,
  now: number = Date.now()
): string {
  if (!timestamp) return 'Not loaded yet';
  return `Updated ${formatRelative(timestamp, now)}`;
}

/** `Mar 4 – Mar 11` or `Mar 4 – Apr 2, 2026` for a range header. */
export function formatRangeLabel(start: Date, end: Date): string {
  // Both ends of a range boundary are UTC calendar days, so both are rendered
  // and compared in UTC — `getFullYear()` on a UTC-midnight instant in a
  // negative-offset zone can read as the *previous* year and force the
  // with-year form on a same-year range.
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const left = UTC_DAY_FMT.format(start);
  const right = sameYear ? UTC_DAY_FMT.format(end) : UTC_DAY_YEAR_FMT.format(end);
  return `${left} – ${right}`;
}
