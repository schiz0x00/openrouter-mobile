/**
 * Shared API-key form logic — the one home for the choices and captions both
 * key screens render.
 *
 * This module existed as two byte-identical copies (`keys.tsx` and
 * `key/[hash].tsx`): the reset-period options, the name fallback and the cap
 * meter caption were pasted into each screen, and the copies had already
 * drifted once — the list compacted a cap to "$1.2K of $2K" while the detail
 * screen spelled it "$1,234.56 of $2,000", so the same key read as two
 * different accounts. Safety copy (the reset choices, what "no limit" means)
 * now has exactly one place to change.
 *
 * Everything here reads the server's own fields through
 * `summarizeKeyUsage` (`lib/analytics`) and formats through `lib/format`.
 * Nothing recomputes a cost: the caption pairs the windowed spend
 * `summarizeKeyUsage` exposes as `windowedSpend` (derived from the server's
 * `limit_remaining`) with the server-reported `limit`, so caption, meter
 * fill and percent all describe the same reset window. Lifetime `usage`
 * is shown only where it is labelled as lifetime.
 */

import { summarizeKeyUsage, type KeyUsageSummary } from '../../lib/analytics/summary';
import type { ApiKey, LimitReset } from '../../lib/api/schemas';
import { formatMoney } from '../../lib/format/numbers';

export const RESET_OPTIONS = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'never', label: 'Never' },
] as const;

export type ResetChoice = (typeof RESET_OPTIONS)[number]['value'];

export const RESET_TO_API: Record<ResetChoice, 'daily' | 'weekly' | 'monthly' | null> = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
  never: null,
};

/**
 * Narrows the *read* side of `limit_reset` to the choices the form offers.
 *
 * The wire type is an open string, so a cadence the app does not know about
 * ("yearly") must not be silently rendered as "Never" — that asserts a limit
 * policy the server never set. It maps to `never` for the *selector* only;
 * a caller that needs to surface the reported cadence verbatim reads
 * `limit_reset` itself beside the picker.
 */
export function asResetChoice(value: LimitReset): ResetChoice {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? value : 'never';
}

/** The name a key is shown by everywhere: its chosen name, its redacted label. */
export function displayName(key: Pick<ApiKey, 'name' | 'label'>): string {
  return key.name?.trim() || key.label || 'Unnamed key';
}

/**
 * Whether the key carries a spend cap at all.
 *
 * Accepts either record shape a screen may be holding — the `/keys` record
 * (`ApiKey`) or a `summarizeKeyUsage` result — because both name the cap
 * `limit`, and `limit: null` is the same fact in each: no cap, the key can
 * spend the whole balance. An absent `limit` is treated the same way
 * `summarizeKeyUsage` treats it (unavailable reads as uncapped there).
 */
export function isKeyCapped(key: { limit?: number | null | undefined }): boolean {
  // 0 reads as "No limit" (formatCap): a zero cap cannot be produced by any
  // write route, and treating it as a real cap would suppress the uncapped
  // warning and block the edit form.
  return key.limit !== null && key.limit !== undefined && key.limit !== 0;
}

/**
 * The shape `capMeterCaption` reads: a `summarizeKeyUsage` result, or the
 * `/keys` record it is summarised from. The two are told apart by their
 * remaining-field spelling (`limitRemaining` vs `limit_remaining`).
 */
export type CapMeterInput =
  | KeyUsageSummary
  | {
      usage?: number | null | undefined;
      limit?: number | null | undefined;
      limit_remaining?: number | null | undefined;
    };

/**
 * "used of cap" for a meter caption, rendered identically on the list and on
 * the key's own screen so the two can never disagree about the same numbers.
 *
 * An uncapped key has no meter to caption; the string it returns is the
 * standing wording for that state ("No spend cap"), kept here so a caller
 * that still renders a caption beside a null value says the same thing in
 * both places.
 */
export function capMeterCaption(keySummary: CapMeterInput): string {
  const summary: KeyUsageSummary =
    'limitRemaining' in keySummary || 'isUncapped' in keySummary
      ? (keySummary as KeyUsageSummary)
      : summarizeKeyUsage({
          usage: keySummary.usage ?? null,
          limit: keySummary.limit ?? null,
          limit_remaining: keySummary.limit_remaining ?? null,
        });
  if (summary.isUncapped || summary.limit === null || summary.limit === 0) return 'No spend cap';
  const spent = summary.windowedSpend ?? summary.spentInWindow ?? summary.usage;
  return `${formatMoney(spent)} of ${formatMoney(summary.limit)}`;
}
