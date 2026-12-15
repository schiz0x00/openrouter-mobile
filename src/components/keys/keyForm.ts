/**
 * Shared API-key form logic: reset choices, name fallback, cap caption.
 * Reads server fields via `summarizeKeyUsage`, formats via `lib/format`;
 * nothing recomputes a cost. The caption pairs the windowed spend derived
 * from `limit_remaining` with the server-reported `limit`.
 */

import { summarizeKeyUsage, type KeyUsageSummary } from '../../lib/analytics/summary';
import type { ApiKey, LimitReset } from '../../lib/api/schemas';
import { decimalSeed, formatMoney, NO_SPEND_CAP_LABEL } from '../../lib/format/numbers';

export const RESET_OPTIONS = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'never', label: 'Never' },
] as const;

export type ResetChoice = (typeof RESET_OPTIONS)[number]['value'];

/** The one cap-mode choice, same order/labels on create and edit. */
export const CAP_MODE_OPTIONS = [
  { value: 'capped', label: 'Cap it' },
  { value: 'uncapped', label: 'No limit' },
] as const;
export type CapMode = (typeof CAP_MODE_OPTIONS)[number]['value'];
/** Alias of `NO_SPEND_CAP_LABEL` in `lib/format/numbers`, kept for existing importers. */
export const UNCAPPED_TERM = NO_SPEND_CAP_LABEL;

/** Alias of `decimalSeed` in `lib/format/numbers`, kept for existing importers. */
export { decimalSeed };

export const RESET_TO_API: Record<ResetChoice, 'daily' | 'weekly' | 'monthly' | null> = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
  never: null,
};

/**
 * Narrows the read side of `limit_reset` to form choices. An unknown cadence
 * maps to `never` for the selector only — it must not render as "Never" policy.
 */
export function asResetChoice(value: LimitReset): ResetChoice {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? value : 'never';
}

/** The one Name-field copy, identical on create and edit screens. */
export const NAME_PLACEHOLDER = 'What this key is for';
export const NAME_HINT = 'A short description of what this key is used for';

/** The one caption under the reset-period picker, on both key screens. */
export function resetCaption(choice: ResetChoice): string {
  return choice === 'never'
    ? 'The cap does not refill automatically.'
    : 'How often the cap refills to its full amount.';
}

/** C0/C1 controls, BiDi marks/overrides/isolates, and U+FEFF — same set `summarizeKeyUsage` strips. */
const LABEL_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩﻿]/g;

/** Code-point cap for the label fallback, matching the schema boundary cap. */
const LABEL_MAX_CODE_POINTS = 256;

/** Caps a string at `max` code points without splitting a surrogate pair. */
function capLabelCodePoints(value: string, max: number): string {
  // Fast path: code units ≤ max implies code points ≤ max.
  if (value.length <= max) return value;
  let out = '';
  let count = 0;
  for (const cp of value) {
    if (count >= max) break;
    out += cp;
    count += 1;
  }
  return out;
}

/** Key-name cap matching the read-side display cap; enforced at field and submit. */
export const KEY_NAME_MAX_LENGTH = 256;

/**
 * Caps a key name at `max` code points for submission, dropping unpaired
 * surrogates (a unit-based slice can split an astral pair; JSON would store
 * the lone surrogate as U+FFFD). Unlike the display cap, which preserves them.
 */
export function capKeyNameForSubmit(value: string, max = KEY_NAME_MAX_LENGTH): string {
  let out = '';
  let count = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp >= 0xd800 && cp <= 0xdfff) continue;
    if (count >= max) break;
    out += ch;
    count += 1;
  }
  return out;
}

/**
 * Label fallback for display: strips controls/BiDi, caps at 256 code points.
 * Runs here too because a legacy stored profile can reach the form raw.
 * Also used for the Keys list search haystack so search sees the shown label.
 */
export function sanitiseLabelFallback(label: string | null | undefined): string | null {
  if (label == null) return null;
  const stripped = label.replace(LABEL_CONTROL_RE, '').trim();
  if (stripped === '') return null;
  return capLabelCodePoints(stripped, LABEL_MAX_CODE_POINTS);
}

/** The name a key is shown by everywhere: its chosen name, its redacted label. */
export function displayName(key: Pick<ApiKey, 'name' | 'label'>): string {
  return key.name?.trim() || sanitiseLabelFallback(key.label) || 'Unnamed key';
}

/** Whether the key carries a spend cap (`limit` null/absent/0 = uncapped). */
export function isKeyCapped(key: { limit?: number | null | undefined }): boolean {
  // 0 reads as "No spend cap"; no write route produces it, so it is not a cap.
  return key.limit !== null && key.limit !== undefined && key.limit > 0;
}

/** Shape `capMeterCaption` reads: a summary, or the `/keys` record it came from. */
export type CapMeterInput =
  | KeyUsageSummary
  | {
      usage?: number | null | undefined;
      limit?: number | null | undefined;
      limit_remaining?: number | null | undefined;
    };

/**
 * "used of cap" caption, identical on list and detail screens.
 * Uncapped branch is defensive only (callers gate on capped):
 * returns "Spend cap" so it doesn't repeat the uncapped label.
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
  // `?? null`: no spend reported must dash, not fabricate $0.
  const spent = summary.windowedSpend ?? summary.usage ?? null;
  return `${formatMoney(spent)} of ${formatMoney(summary.limit)}`;
}
