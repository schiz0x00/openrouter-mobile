/**
 * Date and time-range formatting, and the app's canonical range vocabulary.
 *
 * The OpenRouter API works in UTC (`YYYY-MM-DDTHH:MM:SSZ`; `/activity` covers
 * completed UTC days), so every range is defined in UTC and only rendered in
 * the device's zone — users in different zones see the same buckets.
 */

import { saturatedAdd } from './numbers';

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

// Labels name the completed periods actually fetched: 24h ends at the top of
// the current hour and 7d/30d at today's UTC midnight, so the in-progress
// period is never queried. 90d's queried span varies 90–97 days with the
// weekday anchor, so `buildTimeRange` overrides its label with the actual span.
export const RANGE_OPTIONS: readonly { key: RangeKey; label: string; shortLabel: string }[] = [
  { key: '24h', label: 'Previous 24 completed hours', shortLabel: '24H' },
  { key: '7d', label: 'Previous 7 completed days', shortLabel: '7D' },
  { key: '30d', label: 'Previous 30 completed days', shortLabel: '30D' },
  { key: '90d', label: 'Last 90 days', shortLabel: '90D' },
];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Formats an instant for the `/analytics/query` `time_range` object (seconds are mandatory). */
export function toApiTimestamp(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** Midnight UTC on the day containing `date`. */
export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

const RANGE_META = Object.fromEntries(
  RANGE_OPTIONS.map((o) => [o.key, { label: o.label, shortLabel: o.shortLabel }])
) as Record<RangeKey, { label: string; shortLabel: string }>;

/** Snaps an instant down to the bucket grid `fillTimeBuckets` uses. */
function floorToStep(date: Date, step: number): Date {
  return new Date(Math.floor(date.getTime() / step) * step);
}

export function buildTimeRange(key: RangeKey, now: Date = new Date()): TimeRange {
  // Both ends sit on the grid `fillTimeBuckets` walks; an unaligned window
  // would make the leading/trailing bucket partial and miss the lookup.
  let start: Date;
  let end: Date;
  let granularity: TimeRange['granularity'];
  switch (key) {
    case '24h':
      start = floorToStep(new Date(now.getTime() - DAY_MS), HOUR_MS);
      end = new Date(now);
      granularity = 'hour';
      break;
    case '7d':
    case '30d': {
      const days = key === '7d' ? 7 : 30;
      start = startOfUtcDay(new Date(now.getTime() - days * DAY_MS));
      // End at today's UTC midnight: the in-progress day is neither queried
      // nor plotted, so the window is whole completed days only.
      end = startOfUtcDay(now);
      granularity = 'day';
      break;
    }
    case '90d':
      start = floorToStep(new Date(now.getTime() - 90 * DAY_MS), 7 * DAY_MS);
      // End at `now`, not the week start, so the newest days stay in the
      // query; `buildTimeSeries` trims the trailing partial week when plotting.
      end = new Date(now);
      granularity = 'week';
      break;
  }
  const meta = RANGE_META[key];
  const label =
    key === '90d'
      ? `Last ${Math.round((end.getTime() - start.getTime()) / DAY_MS)} days`
      : meta.label;
  return { key, start, end, granularity, label, shortLabel: meta.shortLabel };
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
 * The emit-grid key a row belongs to — the one place that decides where a
 * row lands, so lookups never re-derive it differently. Rows snap onto the
 * range start's grid (not the epoch's); rows beginning slightly before the
 * start clamp into the first bin.
 */
export function bucketKey(
  start: Date,
  granularity: TimeRange['granularity'],
  rowStart: Date
): number {
  const step = granularityToMs(granularity);
  const startMs = start.getTime();
  return startMs + Math.max(0, Math.floor((rowStart.getTime() - startMs) / step)) * step;
}

/**
 * Zero-fills a sparse time series across the whole range, so a day with no
 * traffic plots as zero rather than being skipped. Both the row snapping
 * (`bucketKey`) and the output grid anchor to `start`, keeping the two
 * sequences identical.
 */
export function fillTimeBuckets(
  start: Date,
  end: Date,
  granularity: TimeRange['granularity'],
  rows: readonly { bucketStart: Date; value: number; reported?: boolean }[]
): { bucketStart: Date; value: number; reported: boolean }[] {
  const step = granularityToMs(granularity);
  const startMs = start.getTime();
  const endMs = end.getTime();
  const byBucket = new Map<number, { value: number; reported: boolean }>();
  for (const row of rows) {
    // A row ending at or before `start` contains no window time; without
    // this guard `bucketKey`'s clamp would dump it into the first bin.
    if (row.bucketStart.getTime() <= startMs - step) continue;
    const key = bucketKey(start, granularity, row.bucketStart);
    const existing = byBucket.get(key);
    byBucket.set(key, {
      value: saturatedAdd(existing?.value ?? 0, row.value),
      // Reported when any row for this bucket reported (a reported 0 counts).
      reported: (existing?.reported ?? false) || row.reported === true,
    });
  }

  const out: { bucketStart: Date; value: number; reported: boolean }[] = [];
  for (let t = startMs; t < endMs; t += step) {
    const bucket = byBucket.get(t);
    out.push({
      bucketStart: new Date(t),
      value: bucket?.value ?? 0,
      reported: bucket?.reported ?? false,
    });
  }
  return out;
}

// Formatters are built lazily on first use: this module is imported by the
// query layer and every analytics screen, so constructing them (plus ICU
// probing) at module scope would put that cost on every cold start.
// `shortOffset` variants exist for the hourly readout path only, where the
// DST fall-back repeats a wall-clock hour (`1:00 AM` EDT, then EST) and the
// offset is the only thing that tells the two buckets apart. Day/week
// buckets are UTC calendar days, so their formatters are pinned to UTC;
// instants (hourly buckets, `created_at`) use the local-zone ones.
function lazyFormat(options: Intl.DateTimeFormatOptions): () => Intl.DateTimeFormat {
  let fmt: Intl.DateTimeFormat | undefined;
  return () => (fmt ??= new Intl.DateTimeFormat(undefined, options));
}

const timeFormat = lazyFormat({ hour: 'numeric', minute: '2-digit' });
const timeOffsetFormat = lazyFormat({
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'shortOffset',
});
const fullFormat = lazyFormat({
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const fullOffsetFormat = lazyFormat({
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'shortOffset',
});
const fullYearFormat = lazyFormat({
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const fullYearOffsetFormat = lazyFormat({
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'shortOffset',
});
const utcDayFormat = lazyFormat({ month: 'short', day: 'numeric', timeZone: 'UTC' });
const utcDayYearFormat = lazyFormat({
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});
const localDayFormat = lazyFormat({ month: 'short', day: 'numeric' });
const localDayYearFormat = lazyFormat({ month: 'short', day: 'numeric', year: 'numeric' });

// Current-year lookups for the with/without-year label choice, cached until
// the next Jan 1 on the relevant (local or UTC) boundary. The two years
// differ around New Year in every non-UTC zone, so the caches stay separate.
function makeCurrentYearCache(
  yearOf: (now: number) => number,
  expiresAtOf: (year: number) => number
): () => number {
  let cache: { year: number; expiresAt: number } | undefined;
  return () => {
    const now = Date.now();
    if (cache && now < cache.expiresAt) return cache.year;
    const year = yearOf(now);
    cache = { year, expiresAt: expiresAtOf(year) };
    return year;
  };
}

const currentLocalYear = makeCurrentYearCache(
  (now) => new Date(now).getFullYear(),
  (year) => new Date(year + 1, 0, 1).getTime()
);
const currentUtcYear = makeCurrentYearCache(
  (now) => new Date(now).getUTCFullYear(),
  (year) => Date.UTC(year + 1, 0, 1)
);

/** Axis label for a bucket, at a granularity-appropriate precision. */
export function formatBucketLabel(date: Date, granularity: TimeRange['granularity']): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '—';
  switch (granularity) {
    case 'hour':
      return timeFormat().format(date);
    case 'day':
    case 'week':
      return utcDayFormat().format(date);
  }
}

/**
 * Axis label for an hour tick: identical to the plain time label unless
 * another tick carries the same local hour label (the fall-back repeat), in
 * which case the offset is appended to both so the ticks stay distinct.
 */
export function formatHourAxisLabel(date: Date, tickDates: readonly Date[]): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '—';
  const label = timeFormat().format(date);
  const repeated = tickDates.some(
    (other) =>
      other instanceof Date &&
      !Number.isNaN(other.getTime()) &&
      other.getTime() !== date.getTime() &&
      timeFormat().format(other) === label
  );
  return repeated ? timeOffsetFormat().format(date) : label;
}

/** Explicit calendar day (UTC) for expiry/removal dates — never Today/Yesterday. */
export function formatCalendarDay(value: string | Date): string {
  const date = value instanceof Date ? value : parseCalendarDate(value);
  if (!date || Number.isNaN(date.getTime())) return '—';
  return utcDayYearFormat().format(date);
}

/**
 * Parses an API calendar-date string (`YYYY-MM-DD`, padding optional) to UTC
 * midnight, or `null` when it does not name a real day. Components are
 * compared back against the input because `Date.UTC` silently rolls an
 * impossible date over (`2026-02-31` becomes Mar 3).
 */
function parseCalendarDate(value: string): Date | null {
  const trimmed = value.trim();
  // Anchored at the trailing side: end of string, or a `T`/space time suffix.
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T ])/.exec(trimmed);
  if (!m) {
    // Opens like a calendar date but trails garbage (`2026-09-28junk`):
    // malformed, not another format — `Date.parse` would leniently yield an
    // unrelated instant instead of failing.
    if (/^\d{4}-\d{1,2}-\d{1,2}/.test(trimmed)) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const dnum = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, dnum));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== dnum) {
    return null;
  }
  return date;
}

/**
 * Whether a string opens like a calendar date but names no real day.
 * `Date.parse` rolls an impossible prefix over to a neighbouring instant,
 * so instant paths must refuse it up front via the anchored check above.
 */
export function hasImpossibleCalendarPrefix(value: string): boolean {
  const t = value.trim();
  return /^\d{4}-\d{1,2}-\d{1,2}/.test(t) && parseCalendarDate(t) === null;
}

/**
 * UTC calendar-day label for a single-bucket readout: the year is included
 * outside the current UTC year (compared in UTC, as the buckets are), so a
 * prior-December bucket is not mistaken for next December's. The axis tick
 * (`formatBucketLabel`) deliberately stays yearless for width.
 */
function utcDayReadoutLabel(date: Date): string {
  return date.getUTCFullYear() === currentUtcYear()
    ? utcDayFormat().format(date)
    : utcDayYearFormat().format(date);
}

/**
 * Date+time label for the inspected bucket (axis stays time-only). Hour
 * readouts carry the UTC offset (fall-back repeats); week readouts say
 * `week of …` because the value totals seven days beginning on that date.
 */
export function formatBucketReadout(date: Date, granularity: TimeRange['granularity']): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '—';
  if (granularity === 'hour') return formatTimestamp(date, { timeZoneName: true });
  if (granularity === 'week') return `week of ${utcDayReadoutLabel(date)}`;
  return utcDayReadoutLabel(date);
}

/**
 * Full, unambiguous label for a detail row. The year is included whenever
 * the instant falls outside the current year.
 */
export function formatTimestamp(
  value: string | number | Date | null | undefined,
  options?: { timeZoneName?: boolean }
): string {
  if (value === null || value === undefined) return '—';
  // `new Date(string)` leniently rolls impossible calendar prefixes over and
  // parses trailing garbage, so refuse those strings like the sibling
  // formatters already do; `number`/`Date` inputs are unaffected.
  if (typeof value === 'string' && hasImpossibleCalendarPrefix(value)) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const sameYear = date.getFullYear() === currentLocalYear();
  if (options?.timeZoneName) {
    return sameYear ? fullOffsetFormat().format(date) : fullYearOffsetFormat().format(date);
  }
  return sameYear ? fullFormat().format(date) : fullYearFormat().format(date);
}

/**
 * `Today`, `Yesterday`, `Mar 4`, or `Mar 4, 2024` outside this year.
 *
 * A **string** is a UTC calendar date from the API, rendered and compared in
 * UTC; a **Date** is an instant rendered in the device's zone. Today/
 * Yesterday are decided by calendar-day comparison, never 24h subtraction —
 * DST days are 23/25 hours long, and the subtraction lands a day early.
 */
export function formatDayLabel(value: string | Date, now: Date = new Date()): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '—';
    const localToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const isSameDay = (a: Date, b: Date): boolean =>
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();
    if (isSameDay(value, localToday)) return 'Today';
    if (
      isSameDay(
        value,
        new Date(localToday.getFullYear(), localToday.getMonth(), localToday.getDate() - 1)
      )
    ) {
      return 'Yesterday';
    }
    return value.getFullYear() === localToday.getFullYear()
      ? localDayFormat().format(value)
      : localDayYearFormat().format(value);
  }

  if (value === 'unknown') return '—';
  const date = parseCalendarDate(value);
  if (!date) return '—';
  const today = startOfUtcDay(now);
  if (date.getTime() === today.getTime()) return 'Today';
  if (date.getTime() === today.getTime() - DAY_MS) return 'Yesterday';
  return date.getUTCFullYear() === today.getUTCFullYear()
    ? utcDayFormat().format(date)
    : utcDayYearFormat().format(date);
}

// `Intl.RelativeTimeFormat` is missing in Hermes (every device), so it is
// probed lazily on first use and the fallback below reproduces the
// `numeric: 'auto'` wording in English (the app's strings are English).
type RelativeUnit = 'minute' | 'hour' | 'day' | 'month' | 'year';

/** Probed and built on first use; `undefined` means "not probed yet". */
let relativeFmt: { format(value: number, unit: RelativeUnit): string } | null | undefined;
function relativeFormat(): { format(value: number, unit: RelativeUnit): string } | null {
  if (relativeFmt === undefined) {
    relativeFmt =
      typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
        ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
        : null;
  }
  return relativeFmt;
}

/** The `numeric: 'auto'` wording: `yesterday`/`last month`/`today` at exactly one (or zero). */
function fallbackRelative(value: number, unit: RelativeUnit): string {
  if (value === 0) {
    return unit === 'day' ? 'today' : `this ${unit}`;
  }

  const magnitude = Math.abs(value);
  if (magnitude === 1) {
    if (unit === 'day') return value < 0 ? 'yesterday' : 'tomorrow';
    if (unit === 'month') return value < 0 ? 'last month' : 'next month';
    if (unit === 'year') return value < 0 ? 'last year' : 'next year';
  }

  const unitName = magnitude === 1 ? unit : `${unit}s`;
  return value < 0 ? `${magnitude} ${unitName} ago` : `in ${magnitude} ${unitName}`;
}

function formatRelativeUnit(value: number, unit: RelativeUnit): string {
  const fmt = relativeFormat();
  return fmt ? fmt.format(value, unit) : fallbackRelative(value, unit);
}

/** `just now`, `4 min ago`, `2 h ago`, `3 d ago`. */
export function formatRelative(value: number | null | undefined, now: number = Date.now()): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const deltaSeconds = Math.round((value - now) / 1000);
  const abs = Math.abs(deltaSeconds);
  if (abs < 45) return 'just now';
  const sign = deltaSeconds < 0 ? -1 : 1;
  const minutes = Math.round(abs / 60);
  if (minutes < 60) return formatRelativeUnit(sign * minutes, 'minute');
  const hours = Math.round(abs / 3600);
  if (hours < 24) return formatRelativeUnit(sign * hours, 'hour');
  const days = Math.round(abs / 86_400);
  if (days < 30) return formatRelativeUnit(sign * days, 'day');
  const months = Math.round(abs / 2_592_000);
  if (months < 12) return formatRelativeUnit(sign * Math.max(1, months), 'month');
  const years = Math.round(abs / 31_536_000);
  return formatRelativeUnit(sign * Math.max(1, years), 'year');
}

/**
 * `4 min ago` — the "data is from" line under a screen title. Clamped to
 * `now`: this label is always-past ("Updated …"), so a future timestamp
 * (clock skew) reads "just now", never "Updated in 2 hours".
 */
export function formatLastUpdated(
  timestamp: number | null | undefined,
  now: number = Date.now()
): string {
  if (!timestamp) return 'Not loaded yet';
  return `Updated ${formatRelative(Math.min(timestamp, now), now)}`;
}

/**
 * The instant a spend cap refills, as a timestamp — `null` when there is no
 * reset to count down to. Cadences resolve on the UTC boundary the spend
 * figures beside the countdown are cut on; anything unrecognised returns
 * `null` so the caller can show the value verbatim rather than invent one.
 */
export function nextLimitReset(
  reset: string | null | undefined,
  now: Date = new Date()
): number | null {
  if (reset === null || reset === undefined) return null;
  const value = reset.trim();
  if (value === '') return null;

  const today = startOfUtcDay(now);
  if (value === 'daily') return today.getTime() + DAY_MS;
  if (value === 'weekly') {
    // Next Monday is 1..7 days away, never 0: a Monday "now" counts a full week.
    const daysUntilMonday = (8 - today.getUTCDay()) % 7 || 7;
    return today.getTime() + daysUntilMonday * DAY_MS;
  }
  if (value === 'monthly') return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);

  // Refuse lenient roll-overs (`2026-02-31` → Mar 3) before `Date.parse`.
  if (hasImpossibleCalendarPrefix(value)) return null;

  // An explicit date/timestamp counts only while still ahead.
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed) && parsed > now.getTime()) return parsed;
  return null;
}

/**
 * `in 45m`, `in 4h 12m`, `in 3d 1h`, `in under a minute`. Every unit is
 * floored rather than rounded, so the figure never claims more time than
 * is left; one compact unit system (`m`/`h`/`d`) at every scale.
 */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return `in ${minutes}m`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const restMinutes = minutes % 60;
    return restMinutes === 0
      ? `in ${hours}h`
      : `in ${hours}h ${String(restMinutes).padStart(2, '0')}m`;
  }

  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  if (restHours === 0) return `in ${days}d`;
  return `in ${days}d ${restHours}h`;
}

/**
 * A bounded, never-understated wait for a server-imposed `Retry-After`:
 * "45 seconds", "2m", "1h 30m", "3d" (no leading "in"). Waits of a minute
 * or more round *up* to the next whole minute (90s floored to "1m" would
 * invite a retry 30s early); seconds are ceiled first so 59_001ms reads
 * "1m", never "60 seconds".
 */
export function formatWaitDuration(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return formatCountdown(Math.ceil(seconds / 60) * 60_000).replace(/^in /, '');
}

/** Spelled-out days/hours/minutes for a whole-minute count, zero units omitted. */
function spelledDuration(totalMinutes: number): string {
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  }
  return parts.join(' ');
}

/**
 * Screen-reader form of `formatWaitDuration`: same never-understated
 * rounding, units spelled out (a screen reader speaks "1m" letter by letter).
 */
export function formatWaitDurationSpelled(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '1 second';
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return spelledDuration(Math.ceil(seconds / 60));
}

/** Screen-reader form of `formatCountdown`: floored, units spelled out, unpadded. */
export function formatCountdownSpelled(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'in under a minute';
  return `in ${spelledDuration(minutes)}`;
}

/**
 * `Mar 4 – Mar 11` from the first and last *plotted* bucket starts. A
 * range's `end` is exclusive (for 7d/30d, the midnight starting today), so
 * labelling from `end` would claim a day never plotted. `'hour'` bounds are
 * instants and render local; `'day'`/`'week'` are UTC calendar buckets (a
 * week labels through its last day).
 */
export function formatPointRangeLabel(
  first: number | Date,
  last: number | Date,
  granularity?: TimeRange['granularity'] | { granularity?: TimeRange['granularity'] }
): string {
  const firstMs = first instanceof Date ? first.getTime() : first;
  const lastMs = last instanceof Date ? last.getTime() : last;
  if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) return '—';
  const [startMs, endMs] = firstMs <= lastMs ? [firstMs, lastMs] : ([lastMs, firstMs] as const);
  const gran =
    typeof granularity === 'string' ? granularity : (granularity?.granularity ?? undefined);
  if (gran === 'hour') {
    const start = new Date(startMs);
    const end = new Date(endMs);
    const sameLocalDay =
      start.getFullYear() === end.getFullYear() &&
      start.getMonth() === end.getMonth() &&
      start.getDate() === end.getDate();
    if (sameLocalDay) return localDayFormat().format(start);
    const sameLocalYear = start.getFullYear() === end.getFullYear();
    const left = localDayFormat().format(start);
    const right = sameLocalYear ? localDayFormat().format(end) : localDayYearFormat().format(end);
    return `${left} – ${right}`;
  }
  const effectiveEndMs = gran === 'week' ? endMs + 6 * DAY_MS : endMs;
  return formatRangeLabel(new Date(startMs), new Date(effectiveEndMs));
}

/**
 * How close a key's expiry is: `'expired'`, `'soon'` (inside 30 days), or
 * `'ok'` past that; `null` when there is no expiry to judge. Timestamps
 * compare as instants (exactly `now` is expired, exactly 30 days out is
 * not yet `'soon'`); a bare `YYYY-MM-DD` compares as a whole UTC day.
 */
export function expiryState(
  iso: string | Date | null | undefined,
  now: Date = new Date()
): 'expired' | 'soon' | 'ok' | null {
  if (iso === null || iso === undefined) return null;
  if (typeof iso === 'string') {
    // An impossible calendar prefix judges nothing, whatever follows it.
    if (hasImpossibleCalendarPrefix(iso)) return null;
    const trimmed = iso.trim();
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(trimmed)) {
      // A bare date names a whole UTC day, not its start instant: expired
      // only strictly before today (UTC), soon within the next 30 days.
      const day = parseCalendarDate(trimmed);
      if (!day) return null;
      const dayDiff = Math.round((day.getTime() - startOfUtcDay(now).getTime()) / DAY_MS);
      if (dayDiff < 0) return 'expired';
      if (dayDiff < 30) return 'soon';
      return 'ok';
    }
  }
  const expiryMs = iso instanceof Date ? iso.getTime() : Date.parse(iso);
  if (!Number.isFinite(expiryMs)) return null;
  const diffMs = expiryMs - now.getTime();
  if (diffMs <= 0) return 'expired';
  if (diffMs < 30 * DAY_MS) return 'soon';
  return 'ok';
}

/** `Mar 4 – Mar 11` or `Mar 4 – Apr 2, 2026` for a range header. */
export function formatRangeLabel(start: Date, end: Date): string {
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return '—';
  // Both bounds are UTC calendar days, so compare and render in UTC.
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const left = utcDayFormat().format(start);
  const right = sameYear ? utcDayFormat().format(end) : utcDayYearFormat().format(end);
  return `${left} – ${right}`;
}
