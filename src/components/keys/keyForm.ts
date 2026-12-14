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
import { decimalSeed, formatMoney, NO_SPEND_CAP_LABEL } from '../../lib/format/numbers';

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

/**
 * Plain-decimal expansion for form seeding (handles exponent forms), kept
 * under this name for existing importers. The one definition lives in
 * `lib/format/numbers` (`decimalSeed`), shared with the workspace-budget
 * and guardrail cap editors, so a seeded cap expands identically on every
 * screen that can edit one.
 */
export { decimalSeed };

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
 * The one Name-field copy, rendered identically on the Keys tab's create
 * sheet and the key detail screen's edit form so the two cannot drift into
 * two different explanations of the same field. Both screens carried these
 * as inline literals; this is now their one home.
 */
export const NAME_PLACEHOLDER = 'What this key is for';
export const NAME_HINT = 'A short description of what this key is used for';

/**
 * The one caption under the reset-period picker, rendered identically on the
 * Keys tab's create sheet and the key detail screen's edit form so the two
 * can never drift into two different explanations of the same control.
 * `never` states the consequence (no automatic refill); every cadence the
 * picker offers states what the choice means (how often the cap refills).
 */
export function resetCaption(choice: ResetChoice): string {
  return choice === 'never'
    ? 'The cap does not refill automatically.'
    : 'How often the cap refills to its full amount.';
}

/**
 * C0/C1 controls plus the BiDi marks/overrides/isolates (`U+200E`/`U+200F`,
 * `U+202A`–`U+202E`, `U+2066`–`U+2069`) and `U+FEFF` — the same set
 * `summarizeKeyUsage`'s label cleaning strips (`lib/analytics/summary`).
 */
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

/**
 * Key-name length cap, matching the read-side display cap
 * (`sanitizeDisplayString`, 256 code points in `lib/api/schemas`): an
 * unbounded paste (the classic wrong-field paste from a password manager)
 * must never land a multi-megabyte string in controlled state or in the
 * create/edit payload. Enforced at the field (`maxLength`) and again by
 * slice at submit, so the cap holds even if a platform ignores the prop.
 */
export const KEY_NAME_MAX_LENGTH = 256;

/**
 * Caps a key name at `max` CODE POINTS for submission, dropping unpaired
 * surrogates. `String.slice(0, 256)` counts UTF-16 code units: an astral
 * character (emoji, some CJK) straddling the boundary splits into a lone
 * high surrogate, which JSON escapes and the server stores as U+FFFD — the
 * created name silently differs from what the field showed. Native
 * `maxLength` truncation can produce the same lone surrogate in state on
 * some platforms, so the submit-side cap must also drop unpaired
 * surrogates already present, not merely avoid splitting a pair (`for…of`
 * yields a lone surrogate as its own "code point" in D800–DFFF, which a
 * valid pair never produces — pairs surface as a single >U+FFFF point, so
 * `codePointAt` in D800–DFFF occurs only when unpaired).
 *
 * This is deliberately NOT `capLabelCodePoints` above: that display
 * fallback preserves a lone surrogate already in a stored label (its
 * fast path returns short strings untouched), which is harmless when
 * merely rendering but wrong on submit, where the string is sent to the
 * server. The one home for the submit cap — both the Keys tab create
 * sheet and the key detail rename go through it.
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
 * The label fallback, sanitised for display. Schema-parsed labels already
 * went through this strip at the boundary, but a legacy stored profile can
 * reach the form unsanitised, so the strip/cap runs here too — before the
 * trim/null handling below, so a label of nothing but controls reads as
 * absent (and falls back to "Unnamed key") rather than rendering as
 * invisible spoofable text. `null`/`undefined` stay absent, exactly as
 * before: they fall through to the same fallback.
 *
 * Exported for the Keys list search haystack: searching the raw `label`
 * would match control characters the displayed title strips (and miss the
 * capped form), so the haystack reads the same sanitised label the title
 * shows — `{key.name ?? ''} {sanitiseLabelFallback(key.label) ?? ''}`.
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
  // 0 reads as NO_SPEND_CAP_LABEL ("No spend cap") (formatCap): a zero cap
  // cannot be produced by any write route, and treating it as a real cap
  // would suppress the uncapped warning and block the edit form.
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
  // Explicit `?? null`: a capped key with neither `limit_remaining` nor
  // lifetime `usage` reported has no numerator to show, and `formatMoney`
  // dashes a `null` ("— of $50.00") where a coerced 0 would fabricate one.
  const spent = summary.windowedSpend ?? summary.spentInWindow ?? summary.usage ?? null;
  return `${formatMoney(spent)} of ${formatMoney(summary.limit)}`;
}
