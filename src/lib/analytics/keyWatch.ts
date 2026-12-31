/**
 * Which keys deserve a look today: close to their cap, or spending. Pure:
 * every time is passed in, and an unknown figure stays `null`, never zero.
 */

import type { ApiKey } from '../api/schemas';
import { expiryState } from '../format/dates';
import { CONSUMPTION_WARNING_LEVEL } from './summary';

/**
 * `GET /keys` is offset-only with no documented page size; assume 100 and,
 * at/above it, mark counts as lower bounds rather than account totals.
 */
export const KEYS_PAGE_SIZE = 100;

/** Keys shown before the rest are only counted. */
export const KEY_WATCH_LIMIT = 3;

export interface KeyReadTimes {
  /** When the list was read (ms). */
  readAtMs: number;
  /** Start of the current UTC day (ms). */
  utcDayStartMs: number;
}

/**
 * Today's spend, or `null` when unknown: unreported, or read before the
 * current UTC day began (the figure is then an earlier day's).
 */
export function todaySpend(
  key: Pick<ApiKey, 'usage_daily'>,
  { readAtMs, utcDayStartMs }: KeyReadTimes
): number | null {
  if (readAtMs < utcDayStartMs) return null;
  const daily = key.usage_daily;
  return typeof daily === 'number' && Number.isFinite(daily) ? daily : null;
}

function createdMs(key: Pick<ApiKey, 'created_at'>): number {
  const ms = key.created_at ? Date.parse(key.created_at) : Number.NaN;
  return Number.isNaN(ms) ? Number.MAX_VALUE : ms;
}

/** Oldest first, undated last. */
export function compareOldestFirst(
  a: Pick<ApiKey, 'created_at'>,
  b: Pick<ApiKey, 'created_at'>
): number {
  const at = createdMs(a);
  const bt = createdMs(b);
  return at === bt ? 0 : at < bt ? -1 : 1;
}

/** Today's spend, highest first; unknown last; ties oldest first. Copies. */
export function sortByTodaySpend(keys: readonly ApiKey[], times: KeyReadTimes): ApiKey[] {
  return [...keys].sort((a, b) => {
    const at = todaySpend(a, times) ?? Number.NEGATIVE_INFINITY;
    const bt = todaySpend(b, times) ?? Number.NEGATIVE_INFINITY;
    if (at !== bt) return bt > at ? 1 : -1;
    return compareOldestFirst(a, b);
  });
}

export interface WatchedKey {
  key: ApiKey;
  today: number | null;
  capped: boolean;
  /** Clamped to `[0, limit]`; `null` when uncapped or unreported. */
  remaining: number | null;
  /** 0..1 of the cap consumed; `null` when uncapped or unreported. */
  usedFraction: number | null;
  nearCap: boolean;
}

export interface KeyWatch {
  rows: WatchedKey[];
  /** Keys that qualified beyond the ones in `rows`. */
  moreCount: number;
  /** An eligible key is missing today's spend, or a capped one its remaining amount. */
  hasUnknown: boolean;
  /** Keys neither disabled nor expired. */
  eligibleCount: number;
}

function assess(key: ApiKey, times: KeyReadTimes): WatchedKey {
  const limit = key.limit;
  // Null, 0 and negative limits are all uncapped.
  const capped = typeof limit === 'number' && limit > 0;
  const reported = key.limit_remaining;
  let remaining: number | null = null;
  let usedFraction: number | null = null;
  // Only the reported remainder counts: lifetime usage would make a key
  // whose cap resets look full.
  if (capped && typeof reported === 'number' && Number.isFinite(reported)) {
    remaining = Math.min(limit, Math.max(0, reported));
    // Rounded so float noise cannot put an exact 75% just under the line.
    usedFraction = Math.round(((limit - remaining) / limit) * 1e9) / 1e9;
  }
  return {
    key,
    today: todaySpend(key, times),
    capped,
    remaining,
    usedFraction,
    nearCap: usedFraction !== null && usedFraction >= CONSUMPTION_WARNING_LEVEL,
  };
}

/**
 * Near-cap keys (fullest first), then other keys that spent today (biggest
 * first). Disabled and expired keys are left out, expiry judged as of the
 * read.
 */
export function selectKeysToWatch(keys: readonly ApiKey[], times: KeyReadTimes): KeyWatch {
  const asOf = new Date(times.readAtMs);
  const eligible = keys
    .filter((key) => key.disabled !== true && expiryState(key.expires_at, asOf) !== 'expired')
    // Sorted first so the stable sorts below break ties oldest first.
    .sort(compareOldestFirst)
    .map((key) => assess(key, times));

  const nearCap = eligible
    .filter((entry) => entry.nearCap)
    .sort((a, b) => (b.usedFraction ?? 0) - (a.usedFraction ?? 0));
  const spending = eligible
    .filter((entry) => !entry.nearCap && entry.today !== null && entry.today > 0)
    .sort((a, b) => (b.today ?? 0) - (a.today ?? 0));
  const qualified = [...nearCap, ...spending];

  return {
    rows: qualified.slice(0, KEY_WATCH_LIMIT),
    moreCount: Math.max(0, qualified.length - KEY_WATCH_LIMIT),
    hasUnknown: eligible.some(
      (entry) => entry.today === null || (entry.capped && entry.remaining === null)
    ),
    eligibleCount: eligible.length,
  };
}
