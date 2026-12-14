/**
 * Date and time-range formatting, and the app's canonical range vocabulary.
 *
 * The OpenRouter API works in UTC: `/activity` covers "the last 30 *completed*
 * UTC days" and `/analytics/query` takes ISO-8601 UTC with mandatory seconds
 * (`YYYY-MM-DDTHH:MM:SSZ` — minute precision is rejected). Every range in the
 * app is therefore defined in UTC and only *rendered* in the device's zone, so
 * a user in UTC+13 and a user in UTC-11 are looking at the same buckets.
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

export const RANGE_OPTIONS: readonly { key: RangeKey; label: string; shortLabel: string }[] = [
  // 24h is queried through the hour-floored bucket both callers pass as
  // `now`, so the window ends at the top of the current hour: the
  // in-progress hour is never queried. "Last 24 hours" claimed that hour's
  // spend while excluding it from every total — the label names the 24
  // completed hours actually fetched, like 7d/30d below.
  { key: '24h', label: 'Previous 24 completed hours', shortLabel: '24H' },
  // 7d/30d fetch the previous *completed* UTC days (end floored to today's
  // UTC midnight in `buildTimeRange`), so the label must not claim today is
  // included. 90d's queried span varies 90–97 days with the weekday anchor
  // (and the time of day), so `buildTimeRange` overrides its label with the
  // actual span.
  { key: '7d', label: 'Previous 7 completed days', shortLabel: '7D' },
  { key: '30d', label: 'Previous 30 completed days', shortLabel: '30D' },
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
    case '90d': {
      const start90 = floorToStep(new Date(end.getTime() - 90 * DAY_MS), 7 * DAY_MS);
      const spanDays = Math.round((end.getTime() - start90.getTime()) / DAY_MS);
      return {
        key,
        start: start90,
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
        label: `Last ${spanDays} days`,
      };
    }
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
 * The emit-grid key a row belongs to.
 *
 * **This is the one function that decides where a row lands**, and it is
 * exported so nothing can re-derive the arithmetic and get it subtly
 * differently. Two copies of it already existed and had drifted: the value
 * lookup snapped the row onto the range's grid, while the weighted-mean
 * accumulator in `analytics/series.ts` keyed off the row's *raw* timestamp —
 * so any bucket that was not already grid-aligned (`date__day` carries a full
 * ISO instant, which it does) contributed its value to the chart and silently
 * contributed neither its weight nor anything else to the weighted average.
 * A plausible number, computed from the wrong rows.
 *
 * Rows are snapped onto the *range start*'s grid, not the epoch's, and rows
 * that begin slightly before the start are clamped into the first bin.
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
 * traffic plots as zero rather than being skipped — a gap and a zero are
 * different facts, and only the second one is true here.
 *
 * Rows are snapped with `bucketKey` and the output grid walks from the same
 * start. Anchoring both to `start` rather than to the Unix epoch is what
 * guarantees the two sequences are identical: epoch-anchored day and week
 * steps land on boundaries the emit grid never visits, and every non-zero value
 * silently drops out.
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
    // A row at or more than one step before the start is not "the bucket
    // containing the start" — it is a stray from an earlier window, and
    // `bucketKey`'s clamp would dump its full value into the first bin. A
    // containing bucket `[t, t + step)` must satisfy `t + step > start`:
    // within one step is the legitimate case (a week bucket that begins
    // before a mid-week start still contains it), but a bucket ending
    // exactly at `start` (`t === start - step`) contains no window time.
    // `buildTimeSeries` already guards this upstream; the guard here keeps
    // any direct caller honest too.
    if (row.bucketStart.getTime() <= startMs - step) continue;
    const key = bucketKey(start, granularity, row.bucketStart);
    const existing = byBucket.get(key);
    byBucket.set(key, {
      value: saturatedAdd(existing?.value ?? 0, row.value),
      // Reported when any row for this bucket carried the metric — a
      // reported 0 counts, an absent or unreported row does not. Rows that
      // predate the flag (no `reported`) contribute `false`.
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

/**
 * Date formatters, built lazily on first use and then cached.
 *
 * This module is transitively imported by the query layer and every analytics
 * screen, so constructing seven `Intl.DateTimeFormat`s (plus probing
 * `Intl.RelativeTimeFormat`) at module scope put ICU construction on the cold
 * start path whether or not any date was ever formatted — the same cost
 * `lib/format/numbers.ts` already avoids with its lazy `grouped()` cache.
 * Laziness changes *when* each formatter is built, never what it renders: the
 * options below are identical to the eager versions.
 */
let timeFmt: Intl.DateTimeFormat | undefined;
const timeFormat = (): Intl.DateTimeFormat =>
  (timeFmt ??= new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }));

/**
 * Offset-bearing variants of the hour/full formatters, for the hourly
 * readout path only. On the DST fall-back day the device zone repeats an
 * hour (`1:00 AM` EDT, then `1:00 AM` EST): with no zone named, two buckets
 * an hour apart announce identically in the scrub readout and the peak
 * caption. `shortOffset` (`GMT-4`/`GMT-5`) distinguishes them in every zone,
 * including the ones with no abbreviation to lean on. Axis ticks keep the
 * plain formatter (see `formatHourAxisLabel`): width there is the point,
 * and a tick set with no repeated hour needs no disambiguation.
 */
let timeOffsetFmt: Intl.DateTimeFormat | undefined;
const timeOffsetFormat = (): Intl.DateTimeFormat =>
  (timeOffsetFmt ??= new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  }));

let fullFmt: Intl.DateTimeFormat | undefined;
const fullFormat = (): Intl.DateTimeFormat =>
  (fullFmt ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }));

let fullOffsetFmt: Intl.DateTimeFormat | undefined;
const fullOffsetFormat = (): Intl.DateTimeFormat =>
  (fullOffsetFmt ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  }));

let fullYearFmt: Intl.DateTimeFormat | undefined;
const fullYearFormat = (): Intl.DateTimeFormat =>
  (fullYearFmt ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }));

let fullYearOffsetFmt: Intl.DateTimeFormat | undefined;
const fullYearOffsetFormat = (): Intl.DateTimeFormat =>
  (fullYearOffsetFmt ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  }));

/**
 * Calendar-day formatters, pinned to UTC.
 *
 * Every day and week in this app is a *UTC calendar day*, not an instant: the
 * bucket starting at `2026-09-28T00:00:00Z` holds that day's whole traffic.
 * Formatting it in a `UTC-11` device's zone yields "Sep 27", so the axis label
 * contradicts the data it labels — and contradicts `formatDayLabel` on the same
 * screen, which already compares in UTC. Instants (hourly buckets, a
 * generation's `created_at`) stay on the local-zone formatters, because those
 * genuinely are moments.
 */
let utcDayFmt: Intl.DateTimeFormat | undefined;
const utcDayFormat = (): Intl.DateTimeFormat =>
  (utcDayFmt ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }));

let utcDayYearFmt: Intl.DateTimeFormat | undefined;
const utcDayYearFormat = (): Intl.DateTimeFormat =>
  (utcDayYearFmt ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }));

let localDayFmt: Intl.DateTimeFormat | undefined;
const localDayFormat = (): Intl.DateTimeFormat =>
  (localDayFmt ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }));

let localDayYearFmt: Intl.DateTimeFormat | undefined;
const localDayYearFormat = (): Intl.DateTimeFormat =>
  (localDayYearFmt ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }));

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
 * Axis label for an hour tick. Identical to the plain time label unless
 * another tick in the set carries the same local hour label — the fall-back
 * repeat (`2026-11-01T05:00Z` and `06:00Z` are both `1:00 AM` in
 * America/New_York) — in which case the offset is appended to *both*, so the
 * two ticks read `1:00 AM GMT-4` / `1:00 AM GMT-5` instead of byte-identical
 * labels for different buckets. A tick set with no collision is unchanged:
 * width is why the axis stays time-only, and the offset is spent only where
 * it buys disambiguation.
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
  // An Invalid Date object is truthy, so `!date` alone lets it reach the
  // formatter and throw RangeError — the one formatter that broke the
  // module's dash-instead-of-throwing contract. Same guard as its siblings.
  if (!date || Number.isNaN(date.getTime())) return '—';
  return utcDayYearFormat().format(date);
}

/**
 * Parses an API calendar-date string (`YYYY-MM-DD`, padding optional) to UTC
 * midnight, or `null` when it does not name a real day. The parsed components
 * are compared back against the input because `Date.UTC` silently rolls an
 * impossible date over (`2026-02-31` becomes Mar 3) — rendering that rollover
 * would fabricate a label for a malformed server date.
 */
function parseCalendarDate(value: string): Date | null {
  const trimmed = value.trim();
  // Anchored at the trailing side: end of string, or a `T`/space time suffix
  // (a full timestamp still names its UTC day). Unanchored, `'2026-09-28junk'`
  // matched the prefix and silently rendered as Sep 28.
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T ])/.exec(trimmed);
  if (!m) {
    // Opens like a calendar date but trails garbage: malformed, not another
    // format. Falling through to `new Date(value)` would resurrect it —
    // `Date.parse('2026-09-28junk')` leniently yields an unrelated instant
    // rather than NaN — and fabricate a label for a day nobody reported.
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
 * Whether a string opens like a calendar date (`YYYY-MM-DD…`) but names no
 * real day. `Date.parse` is lenient about exactly this shape — an impossible
 * prefix (`2026-02-31`, `2026-04-31`, a non-leap `2026-02-29`) rolls over to a
 * neighbouring real instant instead of failing — so instant paths that fall
 * back to `Date.parse` must refuse it up front, reusing the anchored
 * `parseCalendarDate` check (which also rejects trailing garbage) rather
 * than re-deriving calendar validity. Exported for the other `Date.parse`
 * eligibility path (`summarizeKeyHeadroom` in `lib/analytics/summary`).
 */
export function hasImpossibleCalendarPrefix(value: string): boolean {
  const t = value.trim();
  return /^\d{4}-\d{1,2}-\d{1,2}/.test(t) && parseCalendarDate(t) === null;
}

/**
 * UTC calendar-day label for a *single-bucket* readout (the scrub readout and
 * the peak captions, which route through `formatBucketReadout`): the year is
 * included whenever the bucket falls outside the current UTC year, mirroring
 * `formatTimestamp`'s outside-this-year rule for instants. Without it, a
 * January 30D/90D window's prior-December buckets read as the *coming*
 * December — the axis tick (`formatBucketLabel`) deliberately stays yearless
 * for width, but a readout names one bucket, so there the year is spent.
 * Compared in UTC because day/week buckets are UTC calendar days: a
 * UTC-midnight bucket in a negative-offset zone is the previous *local*
 * year at New Year, and the local comparison would force (or drop) the year
 * for the wrong day.
 */
function utcDayReadoutLabel(date: Date): string {
  return date.getUTCFullYear() === currentUtcYear()
    ? utcDayFormat().format(date)
    : utcDayYearFormat().format(date);
}

/**
 * Date+time label for the inspected bucket (axis stays time-only).
 *
 * Hour readouts carry the UTC offset: the readout is the one place a user
 * (or a screen reader stepping the plot) lands on a single bucket, and on
 * the fall-back day two distinct hour buckets share a wall-clock label —
 * the offset is what tells the EDT hour from the EST hour. Week readouts
 * say `week of …`: the value is a 7-day total beginning on that date, and a
 * bare `Sep 28` over a seven-day figure presents the week as one day.
 * Day/week readouts carry the year outside the current UTC year (see
 * `utcDayReadoutLabel`), so a cross-year window's December buckets cannot
 * be mistaken for next December's.
 */
export function formatBucketReadout(date: Date, granularity: TimeRange['granularity']): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '—';
  if (granularity === 'hour') return formatTimestamp(date, { timeZoneName: true });
  if (granularity === 'week') return `week of ${utcDayReadoutLabel(date)}`;
  return utcDayReadoutLabel(date);
}

/**
 * The current local year, cached until local Jan 1 of next year.
 *
 * `formatTimestamp` runs per detail row, so asking `new Date()` for the year
 * on every call allocated a fresh `Date` just to compare against — the cache
 * removes that without changing any output: the cached year is only ever
 * served while local time is still inside it, and the expiry is the first
 * instant of the following year, after which the year is recomputed.
 */
let currentYearCache: { year: number; expiresAt: number } | undefined;

function currentLocalYear(): number {
  const now = Date.now();
  if (currentYearCache && now < currentYearCache.expiresAt) return currentYearCache.year;
  const year = new Date(now).getFullYear();
  currentYearCache = { year, expiresAt: new Date(year + 1, 0, 1).getTime() };
  return year;
}

/**
 * The current UTC year, cached until Jan 1 (UTC) of next year — the same
 * `formatTimestamp` cache, cut on the UTC boundary `utcDayReadoutLabel`
 * compares against. Kept separate from `currentLocalYear`: the two years
 * differ around New Year in every non-UTC zone, which is exactly where
 * the readout's year decision is being made.
 */
let currentUtcYearCache: { year: number; expiresAt: number } | undefined;

function currentUtcYear(): number {
  const now = Date.now();
  if (currentUtcYearCache && now < currentUtcYearCache.expiresAt) return currentUtcYearCache.year;
  const year = new Date(now).getUTCFullYear();
  currentUtcYearCache = { year, expiresAt: Date.UTC(year + 1, 0, 1) };
  return year;
}

/**
 * Full, unambiguous label for a detail row. The year is included whenever the
 * instant falls outside the current year — without it, a key expiring next
 * March is indistinguishable from one expiring this March.
 */
export function formatTimestamp(
  value: string | number | Date | null | undefined,
  options?: { timeZoneName?: boolean }
): string {
  if (value === null || value === undefined) return '—';
  // Strings only: a bare `new Date(value)` leniently rolls an impossible
  // calendar prefix (`2026-02-31T…`) over to a neighbouring real instant and
  // parses trailing garbage (`2026-09-28junk`) to an unrelated one — engine-
  // dependent dates presented as fact in detail rows. Refuse them like every
  // sibling formatter (`expiryState`, `nextLimitReset`, `formatCalendarDay`)
  // already does; `number`/`Date` inputs are instants already and unaffected.
  if (typeof value === 'string' && hasImpossibleCalendarPrefix(value)) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const sameYear = date.getFullYear() === currentLocalYear();
  // `timeZoneName` appends the short UTC offset (`GMT-4`). Default off: most
  // detail rows name an unambiguous instant and the offset is noise there.
  // The hourly readout/peak paths turn it on, because a repeated fall-back
  // hour is ambiguous without it (see `formatBucketReadout`).
  if (options?.timeZoneName) {
    return sameYear ? fullOffsetFormat().format(date) : fullYearOffsetFormat().format(date);
  }
  return sameYear ? fullFormat().format(date) : fullYearFormat().format(date);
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
 *
 * **Calendar days, not elapsed hours.** "Yesterday" is decided by comparing the
 * `(year, month, day)` triple, never by subtracting 24h from midnight. Those are
 * only the same thing on a day that is 24 hours long, and roughly half the
 * world's zones have days that are not: a transition at or near local midnight
 * makes midnight-to-midnight 23 or 25 hours, and the subtraction then lands on
 * the day *before* yesterday. In `Africa/Cairo` on 2024-04-27 (clocks jumped
 * 00:00 → 01:00 the day before) the arithmetic resolved a real Friday to
 * Thursday and rendered `Apr 26` where `Yesterday` was the only true answer.
 * Building "yesterday" as `new Date(y, m, d - 1)` sidesteps the offset entirely:
 * the `Date` constructor does the calendar arithmetic in the device's zone.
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

/**
 * `Intl.RelativeTimeFormat` is not implemented in Hermes, which is the engine
 * every real device runs — the web build gets it from the browser, but Android
 * and iOS both throw `undefined cannot be used as a constructor` on it. The
 * app used to build this at module scope, so the crash took down the whole
 * app on launch rather than one label.
 *
 * The native `Intl` formatter is used when the engine has it, so a platform
 * that adds it later gets real localisation for free. Where it is missing the
 * fallback below reproduces the `numeric: 'auto'` wording the app was written
 * against, in English — the app's strings are English throughout, so there is
 * no locale to lose.
 */
type RelativeUnit = 'minute' | 'hour' | 'day' | 'month' | 'year';

/**
 * Probed and built on first use, like the date formatters above: the answer
 * (including "not available" on Hermes) is cached, but the probe itself stays
 * off the module-load path. `undefined` means "not probed yet".
 */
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

const RELATIVE_UNITS: Record<RelativeUnit, string> = {
  minute: 'minute',
  hour: 'hour',
  day: 'day',
  month: 'month',
  year: 'year',
};

/**
 * The `numeric: 'auto'` wording, which is not the plain "N units ago" form.
 *
 * `auto` replaces the nearest unit with its word when the value is exactly
 * one: `yesterday` rather than `1 day ago`, `last month` rather than
 * `1 month ago`, `today` for zero. Everything else is "N units ago" / "in N
 * units", with the unit pluralised past one.
 */
function fallbackRelative(value: number, unit: RelativeUnit): string {
  if (value === 0) {
    return unit === 'day' ? 'today' : `this ${RELATIVE_UNITS[unit]}`;
  }

  const magnitude = Math.abs(value);
  if (magnitude === 1) {
    if (unit === 'day') return value < 0 ? 'yesterday' : 'tomorrow';
    if (unit === 'month') return value < 0 ? 'last month' : 'next month';
    if (unit === 'year') return value < 0 ? 'last year' : 'next year';
  }

  const unitName = magnitude === 1 ? RELATIVE_UNITS[unit] : `${RELATIVE_UNITS[unit]}s`;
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
 * `4 min ago` — the standard "data is from" line under a screen title.
 *
 * Clamped to `now`: this label's semantics are always-past ("Updated …"), so
 * a timestamp ahead of the clock (skew, a server clock ahead of the device)
 * must read "just now", never "Updated in 2 hours". The clamp lives here and
 * not in `formatRelative`, whose future direction is legitimate elsewhere.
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
 * reset to count down to.
 *
 * `limit_reset` is an **open string** on the wire (`limitResetSchema`): the
 * documented values are the three cadences below, and the field can also carry
 * a date. Anything unrecognised returns `null` so the caller can show the value
 * verbatim — which is what the key detail screen already does for a cadence its
 * picker cannot express. Inventing a cadence for an unknown string would put a
 * confident countdown under a cap that refills on some other rule entirely.
 *
 * Cadences resolve on the **UTC** boundary, because that is the boundary every
 * spend figure beside this countdown is cut on (`usage_daily` is the current UTC
 * day). A "daily" reset resolved at local midnight would tick down to a moment
 * that disagrees with the number it sits under.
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
    // `getUTCDay()` is 0 on Sunday. The next Monday is 1..7 days away, never 0,
    // so a Monday "now" counts down a full week rather than reporting the
    // boundary it is standing on.
    const daysUntilMonday = (8 - today.getUTCDay()) % 7 || 7;
    return today.getTime() + daysUntilMonday * DAY_MS;
  }
  if (value === 'monthly') return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);

  // An impossible calendar prefix (`2026-02-31…`) is not a date: `Date.parse`
  // would leniently roll it over to a real instant and invent a countdown to
  // a day nobody reported. Refuse it before that leniency can fire.
  if (hasImpossibleCalendarPrefix(value)) return null;

  // A date, or a timestamp, in place of a cadence. Usable only if it parses and
  // is still ahead: a reset instant in the past means the key is stale, and
  // "in -2 days" is not a countdown.
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed) && parsed > now.getTime()) return parsed;
  return null;
}

/**
 * `in 45m`, `in 4h 12m`, `in 3d 1h`, `in under a minute`.
 *
 * A countdown, not a timestamp: the reader's question is whether the cap in
 * front of them refills while they are still working. Every unit is floored
 * rather than rounded, so the figure never claims more time than is left.
 *
 * One compact unit system at every scale (`m`/`h`/`d`, minutes zero-padded
 * whenever hours are shown). The previous cascade spelled units out in some
 * bands (`45 min`, `1 day`, `21 days`) and abbreviated them in others
 * (`2h 05m`, `3d 1h`), so a single countdown changed dialect as it crossed
 * each boundary — the same caption reading two different languages a day
 * apart.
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
 * A bounded, never-understated wait for a `Retry-After` the server imposed:
 * "45 seconds", "2m", "1h 30m", "3d" (no leading "in").
 *
 * `formatCountdown` floors every unit (right for a cap-reset countdown, wrong
 * here: 90s floored to "1m" invites a retry 30s early), so waits of a minute
 * or more are first rounded *up* to the next whole minute. The result is
 * bounded at every scale, where `formatDuration` grows unbounded minutes
 * ("180 m 00 s"). This is the one copy: `ErrorState`'s wait prose/button and
 * Connect's retry-after hint all read here.
 *
 * The ceiling is applied to *seconds* first, then the sub-minute branch is
 * decided on the ceiled count: 59_001ms ceils to 60 seconds, which is no
 * longer a seconds wait, so it reads "1m" — never the contradictory
 * "60 seconds" beside a "1 minute" spoken elsewhere for the same moment.
 * A part-second remainder under a minute still counts as waiting that
 * second (45_001 → "46 seconds").
 */
export function formatWaitDuration(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return formatCountdown(Math.ceil(seconds / 60) * 60_000).replace(/^in /, '');
}

/**
 * Spelled-out days/hours/minutes for a whole-minute count, zero units
 * omitted — the spoken companion to the compact countdown dialect. Shared
 * by the two spelled forms below; each applies its own rounding (ceil for
 * a server-imposed wait, floor for a cap-reset countdown) before calling.
 */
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
 * The screen-reader form of {@link formatWaitDuration}: the same
 * never-understated rounding (ceiled seconds, then ceiled minutes) with
 * units spelled out ("1 minute", "1 hour 30 minutes") instead of the
 * compact dialect a screen reader speaks letter-by-letter. Mirrors
 * `formatRetryAfterDurationSpelled` in `lib/api/errors`, which cannot be
 * imported here without a cycle (that module imports this one).
 */
export function formatWaitDurationSpelled(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '1 second';
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return spelledDuration(Math.ceil(seconds / 60));
}

/**
 * The screen-reader form of {@link formatCountdown}: floor-based like the
 * compact countdown ("in under a minute" under a minute, never a claim of
 * more time than is left), units spelled out with no zero-padding
 * ("in 1 hour 5 minutes", not the visual "in 1h 05m").
 */
export function formatCountdownSpelled(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'in under a minute';
  return `in ${spelledDuration(minutes)}`;
}

/**
 * `Mar 4 – Mar 11` from the first and last *plotted* bucket starts, in epoch
 * ms (the `t` a series point carries).
 *
 * This exists because a range's `end` is exclusive: for 7d/30d it is the
 * midnight that *starts* today, and the last bucket actually plotted is
 * yesterday — labelling the caption with `formatRangeLabel(start, end)`
 * claimed a day of data that was never queried or plotted ("Sep 21 – Sep 28"
 * over seven buckets Sep 21–27), and disagreed with the chart's own axis.
 * Callers pass `points[0].t` and `points.at(-1).t` instead, which is right
 * for every granularity: post-trim last week for 90d, retained hours for
 * 24h. `Date`s are accepted too, for callers holding them. An unusable
 * bound renders `—`; a reversed pair is swapped rather than printed
 * backwards.
 *
 * `granularity` decides the zone: `'hour'` bounds are instants and render
 * (and compare) in the device's zone, collapsing a same-local-day window
 * to one label; `'day'`/`'week'` (and the two-argument default) are UTC
 * calendar buckets and keep the UTC formatters. Callers holding a series
 * pass `series.granularity`.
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
    // Hourly buckets are *instants* on the 24H range, and instants stay local
    // everywhere else in the app (`formatBucketLabel` uses the local time
    // formatter for hours). Delegating to the UTC range label captioned a
    // single-local-day window as spanning two UTC dates, disagreeing with
    // the peak day the chart announces. Compare and format in the device
    // zone, collapsing a same-local-day range to its one day label.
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
  // Day/week buckets are UTC calendar buckets, so the UTC range label is
  // correct for them (and remains the default for two-argument callers).
  // Week buckets cover 7 days: label through the last day of the final week.
  const effectiveEndMs = gran === 'week' ? endMs + 6 * DAY_MS : endMs;
  return formatRangeLabel(new Date(startMs), new Date(effectiveEndMs));
}

/**
 * How close a key's expiry is: `'expired'`, `'soon'` (inside 30 days), or
 * `'ok'` past that. `null` when there is no expiry to judge — absent,
 * empty, or unparseable — because "no expiry reported" and "never expires"
 * are different facts and only the caller knows which the `null` holds.
 *
 * `now` is a parameter (defaulting to the current instant) so the boundary
 * is testable without a clock, following `formatDayLabel`'s precedent. For
 * timestamps the comparison is between instants, so timezones do not enter
 * into it; an expiry at exactly `now` is already expired, and one exactly
 * 30 days out is not yet `'soon'`. A bare `YYYY-MM-DD` string is instead
 * compared as a UTC calendar day against today (see the branch below).
 */
export function expiryState(
  iso: string | Date | null | undefined,
  now: Date = new Date()
): 'expired' | 'soon' | 'ok' | null {
  if (iso === null || iso === undefined) return null;
  // A bare calendar date (`YYYY-MM-DD` — a model's `expiration_date`, "after
  // this day the model may be removed") names a whole UTC day, not the
  // instant at its start. Compared as instants, `Date.parse('2026-09-28')`
  // is midnight at the *start* of Sep 28, so the date already read
  // `'expired'` for all of Sep 28 — and the 30-day `soon` boundary sat up to
  // a day early. Compare calendar days instead: expired only once the date
  // is strictly before today (UTC), soon within the next 30 days. An
  // impossible bare date (`2026-02-31`) judges nothing, like any other
  // unparseable input. Timestamps and `Date`s keep instant semantics, so a
  // key's `expires_at` is judged exactly as before.
  if (typeof iso === 'string') {
    // An impossible calendar prefix judges nothing, whatever follows it: a
    // bare `2026-02-31` is refused by the branch below, but a timestamped
    // `2026-02-31T…` would otherwise reach the lenient `Date.parse` below
    // and roll over to a real (wrong) instant.
    if (hasImpossibleCalendarPrefix(iso)) return null;
    const trimmed = iso.trim();
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(trimmed)) {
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
  // Both ends of a range boundary are UTC calendar days, so both are rendered
  // and compared in UTC — `getFullYear()` on a UTC-midnight instant in a
  // negative-offset zone can read as the *previous* year and force the
  // with-year form on a same-year range.
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const left = utcDayFormat().format(start);
  const right = sameYear ? utcDayFormat().format(end) : utcDayYearFormat().format(end);
  return `${left} – ${right}`;
}
