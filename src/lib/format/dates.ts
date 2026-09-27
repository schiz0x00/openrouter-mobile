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
 * Builds a range ending at `now`, floored to the bucket boundary so the
 * partial bucket at the top of the chart is either complete or absent — a
 * half-height final bar reads as a data drop that never happened.
 */
const RANGE_META: Record<RangeKey, { label: string; shortLabel: string }> = RANGE_OPTIONS.reduce(
  (acc, option) => {
    acc[option.key] = { label: option.label, shortLabel: option.shortLabel };
    return acc;
  },
  {} as Record<RangeKey, { label: string; shortLabel: string }>
);

export function buildTimeRange(key: RangeKey, now: Date = new Date()): TimeRange {
  const end = new Date(now);

  switch (key) {
    case '24h':
      return {
        key,
        start: new Date(end.getTime() - DAY_MS),
        end,
        granularity: 'hour',
        ...RANGE_META['24h'],
      };
    case '7d':
      return {
        key,
        start: startOfUtcDay(new Date(end.getTime() - 7 * DAY_MS)),
        end,
        granularity: 'day',
        ...RANGE_META['7d'],
      };
    case '30d':
      return {
        key,
        start: startOfUtcDay(new Date(end.getTime() - 30 * DAY_MS)),
        end,
        granularity: 'day',
        ...RANGE_META['30d'],
      };
    case '90d':
      return {
        key,
        start: startOfUtcDay(new Date(end.getTime() - 90 * DAY_MS)),
        end,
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
  const byBucket = new Map<string, number>();
  for (const row of rows) {
    const t = row.bucketStart.getTime();
    // Snap to the grid so a server bucket of 00:00:00Z matches ours exactly.
    const snapped = Math.floor(t / step) * step;
    byBucket.set(String(snapped), (byBucket.get(String(snapped)) ?? 0) + row.value);
  }

  const out: { bucketStart: Date; value: number }[] = [];
  for (let t = startMs; t < endMs; t += step) {
    out.push({ bucketStart: new Date(t), value: byBucket.get(String(t)) ?? 0 });
  }
  return out;
}

const TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const DAY_FMT = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const DAY_YEAR_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const FULL_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** Axis label for a bucket, at a granularity-appropriate precision. */
export function formatBucketLabel(date: Date, granularity: TimeRange['granularity']): string {
  switch (granularity) {
    case 'hour':
      return TIME_FMT.format(date);
    case 'day':
    case 'week':
      return DAY_FMT.format(date);
  }
}

/** Full, unambiguous label for a detail row. */
export function formatTimestamp(value: string | number | Date | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return FULL_FMT.format(date);
}

/** `Today`, `Yesterday`, `Mar 4`, or `Mar 4, 2024` if outside this year. */
export function formatDayLabel(value: string | Date, now: Date = new Date()): string {
  const date = value instanceof Date ? value : new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return '—';
  const today = startOfUtcDay(now);
  const dayMs = DAY_MS;
  if (date.getTime() === today.getTime()) return 'Today';
  if (date.getTime() === today.getTime() - dayMs) return 'Yesterday';
  return date.getUTCFullYear() === today.getUTCFullYear()
    ? DAY_FMT.format(date)
    : DAY_YEAR_FMT.format(date);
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
  const sameYear = start.getFullYear() === end.getFullYear();
  const left = DAY_FMT.format(start);
  const right = sameYear ? DAY_FMT.format(end) : DAY_YEAR_FMT.format(end);
  return `${left} – ${right}`;
}
