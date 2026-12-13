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
import { formatMoney, NO_SPEND_CAP_LABEL } from '../../lib/format/numbers';

export const RESET_OPTIONS = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'never', label: 'Never' },
] as const;

export type ResetChoice = (typeof RESET_OPTIONS)[number]['value'];

/** The one cap-mode choice, same order/labels on create and edit (#70). */
export const CAP_MODE_OPTIONS = [
  { value: 'capped', label: 'Cap it' },
  { value: 'uncapped', label: 'No limit' },
] as const;
export type CapMode = (typeof CAP_MODE_OPTIONS)[number]['value'];
/**
 * Canonical uncapped wording for statements: an alias of the one definition
 * in `lib/format/numbers` (`NO_SPEND_CAP_LABEL`), kept under this name for
 * existing importers. The literal lives in exactly one place, so the chip
 * here and the meter statement in `ui/Display` can never drift apart.
 */
export const UNCAPPED_TERM = NO_SPEND_CAP_LABEL;

/** Plain-decimal expansion for form seeding (handles exponent forms). */
export function decimalSeed(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const [mantissa, expStr] = abs.toString().split('e');
  const mant = mantissa ?? '0';
  const exp = expStr ? parseInt(expStr, 10) : 0;
  const digits = mant.replace('.', '');
  const dotPos = (mant.indexOf('.') === -1 ? mant.length : mant.indexOf('.')) + exp;
  let out: string;
  if (dotPos <= 0) out = `0.${'0'.repeat(-dotPos)}${digits}`;
  else if (dotPos >= digits.length) out = `${digits}${'0'.repeat(dotPos - digits.length)}`;
  else out = `${digits.slice(0, dotPos)}.${digits.slice(dotPos)}`;
  return sign + out.replace(/\.?0+$/, (m) => (m.includes('.') ? '' : m));
}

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

/**
 * The one caption under the reset-period picker, rendered identically on the
 * Keys tab's create sheet and the key detail screen's edit form so the two
 * can never drift into two different explanations of the same control. The
 * detail screen also uses it as the refill clause of its cap-amount hint.
 * `never` states the consequence (no automatic refill); every cadence the
 * picker offers states what the choice means (how often the cap refills).
 */
export function resetCaption(choice: ResetChoice): string {
  return choice === 'never'
    ? 'The cap does not refill automatically.'
    : 'How often the cap refills to its full amount.';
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
  return key.limit !== null && key.limit !== undefined && key.limit > 0;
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
 * An uncapped key has no meter to caption. Both callers gate on capped, so
 * this branch is defensive only: it returns the meter's caption half,
 * "Spend cap", so a caller that still renders a caption beside a no-limit
 * meter value reads "Spend cap" over the canonical uncapped label
 * (`NO_SPEND_CAP_LABEL`, "No spend cap") instead of repeating the same
 * statement twice.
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
  if (summary.isUncapped || summary.limit === null || !(summary.limit > 0)) return 'Spend cap';
  const spent = summary.windowedSpend ?? summary.spentInWindow ?? summary.usage;
  return `${formatMoney(spent)} of ${formatMoney(summary.limit)}`;
}
