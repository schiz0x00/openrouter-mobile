/**
 * Model detail.
 *
 * The one screen in the app that answers "should I route to this, and through
 * whom". Three things live here and nowhere else:
 *
 *   1. **Pricing**, in the unit people actually think in — per million tokens —
 *      with every non-zero surcharge broken out rather than hidden inside a
 *      single blended number. A model whose price comes back as the `-1`
 *      "not priced" sentinel says so; it never renders as $0.
 *   2. **Capabilities**, as the facts a request would be built against.
 *   3. **Providers**, ranked cheapest first, with live uptime. This is the
 *      genuinely differentiating section and the reason the screen exists:
 *      nothing else in the app can tell you which of the providers behind a
 *      model is cheapest and how reliable each one has been. Speed is *not*
 *      offered here — `latency_last_30m` and `throughput_last_30m` were null
 *      on all 99 endpoints sampled across 40 models on 2026-09-28, so a "fastest"
 *      claim would be a claim about a number the app can never display.
 *
 * Both endpoints (`/models/{id}` and `/models/{id}/endpoints`) are public, so
 * nothing here is gated on a credential — a Management key would add exactly
 * nothing. Provider data is nonetheless treated as optional throughout: it is
 * absent for some models and the endpoint 404s for others, and neither is an
 * error worth alarming anyone about.
 *
 * There is deliberately no "use in a request" button. This app has no
 * completions surface, and a dead button is worse than no button.
 */

import * as Clipboard from 'expo-clipboard';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import {
  isFreeVariant,
  pricePerMillion,
  resolveIconsRetryEpoch,
  vendorOf,
  type IconsRetryState,
} from '../(tabs)/models';
import {
  announce,
  Button,
  PartialNotice,
  Chip,
  EmptyState,
  ErrorState,
  isOfflinePending,
  InlineLink,
  Screen,
  Section,
  SectionHeader,
  SkeletonList,
  SkeletonPulse,
  SkeletonStats,
  Stat,
  Surface,
  Text,
  type TextTone,
} from '../../components/ui';
import { Icon } from '../../components/ui/Icon';
import { useDisplayFontScale } from '../../components/ui/useDisplayFontScale';
import { VendorLogo } from '../../components/VendorLogo';
import {
  queryKeys,
  settleOrPaused,
  useModel,
  useModelEndpoints,
  useProviderIconsWithMeta,
} from '../../hooks/queries';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import { modelPageUrl } from '../../lib/api/capabilities';
import { isSafeIdentifier } from '../../lib/api/openrouter';
import { openExternalOrSay } from '../../lib/external';
import {
  getPublicRestoreSettled,
  subscribePublicRestoreSettled,
} from '../../lib/storage/restoreSettled';
import { useIsOnline } from '../../hooks/useTabWarm';
import type { ModelEndpoint, Model, ModelPricingOverride } from '../../lib/api/schemas';
import { PROSE_DISPLAY_CONTROL_RE } from '../../lib/api/schemas';
import type { ProviderIconMap } from '../../lib/catalog/vendorLogos';
import {
  expiryState,
  formatCalendarDay,
  formatDayLabel,
  formatLastUpdated,
} from '../../lib/format/dates';
import {
  compactNumber,
  formatDuration,
  formatInteger,
  formatPercentValue,
  formatPricePer1M,
  formatRate,
  formatTokens,
} from '../../lib/format/numbers';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import { Spacing } from '../../theme/tokens';

/**
 * Model ids are `author/slug` and the `:free` variants carry a third segment,
 * so the id contains characters that have to survive the trip through a URL
 * path parameter.
 *
 * Decode behaviour (verified): expo-router decodes a path param once on
 * native and web, so the common case arrives already decoded and passes
 * through untouched. A still-encoded shape (e.g. a web param the router did
 * not decode, or the test harness's raw param) gets exactly one tolerant
 * decode pass here — pinned by the `'amazon%2Fnova-lite-1.0'` test, which
 * asserts `fetchModel` receives `'amazon/nova-lite-1.0'`. A double-encoded
 * value (`%252F`) decodes once to a string still containing `%`, which
 * `isSafeIdentifier` then rejects outright, and dot/empty segments are
 * rejected before any fetch either way — so the one pass cannot amplify a
 * traversal into a valid-looking id.
 */
function decodeModelId(value: string): string {
  if (!value) return '';
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// `isSafeIdentifier` is the shared check from `lib/api/openrouter` (the same
// one `encodeModelId` enforces before any fetch): a bounded plain identifier,
// never whitespace/control/BiDi/backslash/`%`, and no empty or dot segments.
// Rejected ids never reach a query key, a clipboard write, or an echoed
// error string, and the decode/fetch/page-URL paths all agree on validity.

/** A trimmed non-blank string, or `null` — `''`/`'  '` must not pass a `??`. */
function nonBlank(value: string | null | undefined): string | null {
  // `typeof` first: a mocked or future source can hand back a non-string
  // where the schema promises a string, and `.trim()` on it is a crash, not
  // a blank. Non-strings simply have nothing to say.
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * A wire string list narrowed to actual strings. The schema promises arrays
 * of strings, but `join`/spread on a mocked or future shape must degrade to
 * "nothing stated" rather than crash or print `[object Object]`.
 */
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Display-control characters stripped from server strings before they are
 * rendered as visible/spoken labels: C0/C1 controls (tab/newline handled by
 * callers that keep prose line breaks) and the BiDi/format class
 * (zero-width, isolates, embeddings/overrides, BOM) that lets a
 * lab-supplied string visually reorder its own sentence.
 *
 * This uses the prose variant shared with the schema boundary
 * (`PROSE_DISPLAY_CONTROL_RE` in `lib/api/schemas.ts`, imported above):
 * identical to the display class except U+0009/U+000A survive so a
 * description keeps its line breaks. Sharing the one exported class means
 * the schema and this screen cannot drift apart again. The full class
 * matters here — benchmark metric keys are a label source, and this
 * render-side strip remains a defence for any key that reaches the screen
 * by another path; the narrower class it replaced let U+2060, tag
 * characters, Hangul fillers and combining marks survive into
 * rendered/spoken labels.
 */

function stripDisplayControls(value: string): string {
  return value.replace(PROSE_DISPLAY_CONTROL_RE, '');
}

/**
 * The first `max` code points of `value`, scanned without materialising the
 * whole string as a code-point array \u2014 `[...value].slice(0, max)` allocated
 * an array the size of an oversized (multi-megabyte) description on every
 * render just to keep 8192 of them.
 */
function capCodePoints(value: string, max: number): string {
  let out = '';
  let count = 0;
  for (const cp of value) {
    if (count >= max) break;
    out += cp;
    count += 1;
  }
  return out;
}

/** A sane `created` instant (epoch seconds), or `null` for garbage ranges. */
function createdDate(value: number | null | undefined): Date | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  const year = date.getFullYear();
  if (Number.isNaN(date.getTime()) || year < 1990 || year > 2100) return null;
  return date;
}

/* ------------------------------------------------------------- pricing -- */

/**
 * Surcharges beyond prompt/completion, in the order they appear on a bill.
 * Only non-zero entries are rendered — a wall of `$0.00` rows is noise, and the
 * absence of a row is what "this model does not charge for X" looks like.
 */
const PRICE_EXTRAS: readonly { key: string; label: string; unit: ExtraUnit }[] = [
  // Per-token surcharges — these are USD/token and render per 1M.
  { key: 'input_cache_read', label: 'Cache read', unit: 'token' },
  { key: 'input_cache_write', label: 'Cache write', unit: 'token' },
  { key: 'input_cache_write_1h', label: 'Cache write, 1h TTL', unit: 'token' },
  { key: 'input_audio_cache', label: 'Audio cache read', unit: 'token' },
  { key: 'internal_reasoning', label: 'Reasoning tokens', unit: 'token' },
  // Verified live as USD/token (e.g. image 5e-08 -> $0.05 per 1M), not per call.
  { key: 'image', label: 'Image input', unit: 'token' },
  { key: 'image_output', label: 'Image output', unit: 'token' },
  { key: 'audio', label: 'Audio input', unit: 'token' },
  { key: 'audio_output', label: 'Audio output', unit: 'token' },
  // Per-call, flat US dollars (live values 0.0025-0.018). Multiplying this by
  // 1e6 printed "$10,000.00" for a $0.01 search under a "per 1M tokens"
  // heading, on 173 of 458 models. The unit is carried on the entry so a
  // future pricing key cannot silently inherit the wrong one.
  { key: 'web_search', label: 'Web search, per call', unit: 'call' },
];

type ExtraUnit = 'token' | 'call';

/**
 * Reads one pricing field by name. `pricing` is a loose object, so the safe
 * access is a runtime type check rather than an indexed access — an unknown
 * key has to read as "no such price", not as a fabricated `0`.
 */
function readPriceField(model: Model, key: string): number | null {
  const pricing = model.pricing as Record<string, unknown> | null | undefined;
  const raw = pricing?.[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/** One loose pricing-shaped object (model, endpoint, or override) read safely. */
function readPricingFieldValue(source: unknown, key: string): number | null {
  if (source === null || source === undefined || typeof source !== 'object') return null;
  const raw = (source as Record<string, unknown>)[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/**
 * The surcharge fields an override entry itself carries (cache read/write,
 * image, audio, web search, …), in `PRICE_EXTRAS` order. `value` is the raw
 * wire number (per-token for `token` units, flat dollars for `call` units),
 * mirroring `extraPrices` on the base rates. Negative sentinels are not
 * prices and never qualify an entry.
 */
function overrideExtraPrices(
  override: ModelPricingOverride
): { key: string; label: string; unit: ExtraUnit; value: number }[] {
  return PRICE_EXTRAS.flatMap((extra) => {
    const value = readPricingFieldValue(override, extra.key);
    return value !== null && value >= 0
      ? [{ key: extra.key, label: extra.label, unit: extra.unit, value }]
      : [];
  });
}

/** Display string for one surcharge value, unit-correct like `secondaryPriceItems`. */
function formatExtraPrice(unit: ExtraUnit, rawValue: number): string {
  return unit === 'call' ? formatPricePer1M(rawValue) : formatPricePer1M(pricePerMillion(rawValue));
}

/**
 * Whether an override entry prices *anything* — prompt/completion, any
 * surcharge extra, or the flat per-request fee. An entry carrying only a
 * cache-read surcharge (the live-payload shape: cache price doubles above
 * the token threshold while token rates stay) is a priced override, and
 * dropping it reported the base cache rate as if it applied at every size.
 */
function overrideHasPricedSide(override: ModelPricingOverride): boolean {
  if (safePricePerMillion(override.prompt) !== null) return true;
  if (safePricePerMillion(override.completion) !== null) return true;
  if (overrideExtraPrices(override).length > 0) return true;
  const request = readPricingFieldValue(override, 'request');
  return request !== null && request >= 0;
}

/* ------------------------------------------------------- price overrides -- */

/**
 * Names the condition under which a pricing override applies, or `null` when
 * the entry has no condition this app can express.
 *
 * OpenRouter ships three condition shapes and they mean different things to
 * someone reading a price: a prompt-token threshold, a UTC clock window, and
 * a set of weekdays. Rendering all of them under one heading, or dropping the
 * two that are not token thresholds, both misreport when the model actually
 * costs what it costs.
 */
/** The seven weekday names `utc_days` can legitimately carry (lowercase). */
const WEEKDAY_NAMES = new Set([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
]);

function describeOverride(override: ModelPricingOverride): string | null {
  const parts: string[] = [];
  if (override.min_prompt_tokens !== null && override.min_prompt_tokens > 0) {
    parts.push(`Above ${formatTokens(override.min_prompt_tokens)} prompt tokens`);
  }
  if (override.utc_start !== null || override.utc_end !== null) {
    // A window whose end precedes its start wraps past midnight, and printing
    // "16:00–00:00" when the route means "16:00 through to 16:00 tomorrow"
    // would be the kind of quiet wrong this app is otherwise careful about.
    const start = formatClock(override.utc_start);
    const end = formatClock(override.utc_end);
    if (start !== null && end !== null) {
      const wraps = (override.utc_start ?? 0) > (override.utc_end ?? 0);
      parts.push(`From ${start} to ${end} UTC${wraps ? ' the next day' : ''}`);
    } else {
      parts.push('During part of the UTC day');
    }
  }
  if (Array.isArray(override.utc_days) && override.utc_days.length > 0) {
    // Defence-in-depth: the schema now trims/dedupes/drops blanks for
    // `utc_days`, but a mocked or future source can still hand back dupes,
    // padded or cased variants, blanks and non-weekdays — seven entries
    // with a duplicate is not "every day", and eight entries with a blank
    // is not either. Count distinct valid weekdays first, then decide.
    const validDays = new Set<string>();
    for (const day of override.utc_days) {
      if (typeof day !== 'string') continue;
      const normalized = day.trim().toLowerCase();
      if (WEEKDAY_NAMES.has(normalized)) validDays.add(normalized);
    }
    if (validDays.size > 0) {
      const days = [...validDays].map((day) => day.charAt(0).toUpperCase() + day.slice(1));
      parts.push(validDays.size === 7 ? 'Every day' : `On ${days.join(', ')}`);
    }
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

/** An HHMM clock number (`1030`) as `10:30`. `null` for absent or invalid. */
function formatClock(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return null;
  const hhmm = Math.round(value);
  const hours = Math.floor(hhmm / 100);
  const minutes = hhmm % 100;
  if (hours > 23 || minutes > 59) return null;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/* ---------------------------------------------------------- benchmarks -- */

/** Keys that appear in the wild with a name that does not survive snake_case. */
const BENCHMARK_LABELS: Record<string, string> = {
  artificial_analysis: 'Artificial Analysis',
  design_arena: 'Design Arena',
  intelligence_index: 'Intelligence index',
  coding_index: 'Coding index',
  agentic_index: 'Agentic index',
  math_index: 'Math index',
  mmlu_pro: 'MMLU Pro',
  elo: 'ELO',
};

const ACRONYMS = new Set([
  'elo',
  'mmlu',
  'gpqa',
  'aime',
  'math',
  'arc',
  'ifeval',
  'scicode',
  'hle',
  'tau',
  'livebench',
  'musr',
  'swe',
]);

/** How many benchmark rows fit before the section stops being readable. */
const BENCHMARK_LIMIT = 12;

/**
 * Bounds on benchmark materialisation. The `benchmarks` record is
 * server-shaped `unknown` retained whole in the persisted catalog, so a
 * pathological payload must not build an unbounded rows array on every
 * mount: at most a small multiple of what renders is kept, and group/entry
 * scans stop early. (The schema-boundary cap is the spillover half of this
 * fix; this is the render-side bound that holds regardless.)
 */
const BENCHMARK_ROW_CAP = BENCHMARK_LIMIT * 3;
const BENCHMARK_GROUP_CAP = 64;
const BENCHMARK_ENTRY_CAP = 64;

/**
 * A benchmark label string (group/metric/arena/name) safe to render and
 * speak: display controls stripped, whitespace collapsed, capped at 64
 * code points — far above any real benchmark name.
 */
function sanitizeBenchmarkString(value: string): string {
  const collapsed = stripDisplayControls(value).replace(/\s+/g, ' ').trim();
  return capCodePoints(collapsed, 64);
}

function humanizeKey(key: string): string {
  return stripDisplayControls(key)
    .split(/[_\-.\s]+/)
    .filter(Boolean)
    .map((part) =>
      ACRONYMS.has(part.toLowerCase())
        ? part.toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1)
    )
    .join(' ');
}

/**
 * A benchmark index, e.g. `72` or `72.4`.
 *
 * Routed through `src/lib/format` like every other number in the app; a local
 * `toFixed` is how two hand-rolled formatters end up disagreeing with the
 * shared one on the same screen.
 */
function formatIndex(value: number): string {
  return compactNumber(Math.abs(value) >= 100 ? Math.round(value) : value);
}

/**
 * The scale a benchmark row's value lives on. Only Artificial Analysis
 * publishes 0..100 indices; every other group (Design Arena ELOs run
 * ~1100–1400) is on its own scale, and stamping it `/100` or sorting it
 * against a percentage asserts a comparison the data does not support.
 */
type BenchmarkScale = 'percent100' | 'other';

interface BenchmarkRowData {
  label: string;
  /** Raw index value; formatting (and any 0..100 clamping) happens at render. */
  value: number;
  groupLabel: string;
  scale: BenchmarkScale;
}

/**
 * A non-AA value as plain text: integers grouped (`1,150`, never the compact
 * `1.15K`), decimals kept at the precision they arrived with.
 */
function formatOtherBenchmarkValue(value: number): string {
  return Number.isInteger(value) ? formatInteger(value) : formatIndex(value);
}

/**
 * Flattens the open-shaped `benchmarks` object into label/value rows, strongest
 * first.
 *
 * The shape is `{ group: { metric: number } }` in practice, but the schema
 * admits anything, so this reads defensively and simply returns fewer rows when
 * there is less to say. It never invents a row and never renders a dash.
 *
 * The Artificial Analysis group drops its repeated `Artificial Analysis ·`
 * prefix — when every row is AA the section header carries the name, and ten
 * rows repeating it say nothing a header didn't. Other groups keep theirs:
 * stripping `Design Arena ·` too would misattribute an ELO to AA.
 *
 * Order is scale-aware, never a single raw-value sort across scales: the
 * 0..100 AA indices sort strongest first (label as the tiebreak, so equal
 * indices never reshuffle between renders) and every other row follows in
 * server order. Sorting an ELO (~1150) against a percentage (~52) put the
 * ELO first with a full `/100` bar — a number and a unit the API never sent.
 */
function parseBenchmarkNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === '' || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function benchmarkRows(benchmarks: Record<string, unknown> | null | undefined): BenchmarkRowData[] {
  if (!benchmarks) return [];
  const rows: BenchmarkRowData[] = [];
  // Materialisation bound (see BENCHMARK_ROW_CAP): valid rows past the cap
  // are counted by the caps on scan loops below rather than pushed, so a
  // huge record cannot grow this array without limit on every mount. The
  // rendered overflow count therefore saturates at ROW_CAP - LIMIT for
  // pathological payloads; real benchmark sets are far below the cap.
  const pushRow = (row: BenchmarkRowData) => {
    if (rows.length < BENCHMARK_ROW_CAP) rows.push(row);
  };

  let groupCount = 0;
  for (const [group, groupValue] of Object.entries(benchmarks)) {
    groupCount += 1;
    if (groupCount > BENCHMARK_GROUP_CAP) break;
    // Strip before every exact-match lookup: a group key carrying a BiDi
    // override must still resolve as Artificial Analysis (and take its
    // percent100 scale), not silently demote to an unscaled row.
    const cleanGroup = stripDisplayControls(group);
    const groupLabel = Object.hasOwn(BENCHMARK_LABELS, cleanGroup)
      ? (BENCHMARK_LABELS[cleanGroup] as string)
      : humanizeKey(cleanGroup);
    const isArtificialAnalysis = cleanGroup === 'artificial_analysis';
    const scale: BenchmarkScale = isArtificialAnalysis ? 'percent100' : 'other';

    if (typeof groupValue === 'number') {
      if (
        Number.isFinite(groupValue) &&
        !(scale === 'percent100' && (groupValue < 0 || groupValue > 100))
      )
        pushRow({ label: groupLabel, value: groupValue, groupLabel, scale });
      continue;
    }
    if (Array.isArray(groupValue)) {
      let entryCount = 0;
      for (const entry of groupValue) {
        entryCount += 1;
        if (entryCount > BENCHMARK_ENTRY_CAP) break;
        if (typeof entry !== 'object' || entry === null) continue;
        const rec = entry as Record<string, unknown>;
        const eloRaw = rec.elo ?? rec.value ?? rec.score;
        const n = parseBenchmarkNumber(eloRaw);
        if (n === null) continue;
        const arenaRaw =
          typeof rec.arena === 'string'
            ? rec.arena
            : typeof rec.category === 'string'
              ? rec.category
              : null;
        const arena = arenaRaw !== null ? sanitizeBenchmarkString(arenaRaw) || null : null;
        // An Artificial Analysis array entry is a 0..100 index in the same
        // scale as its object-shaped siblings — never an ELO. It takes the
        // group's percent100 scale (and its 0..100 drop, and its
        // strongest-first ordering) with its own name as the label; only
        // non-AA array groups are ELOs on their own scale.
        if (scale === 'percent100' && (n < 0 || n > 100)) continue;
        const nameRaw =
          typeof rec.name === 'string' && rec.name.trim() !== ''
            ? rec.name
            : typeof rec.metric === 'string' && rec.metric.trim() !== ''
              ? rec.metric
              : null;
        const cleanName = nameRaw !== null ? sanitizeBenchmarkString(nameRaw) : null;
        const entryName =
          cleanName !== null && cleanName !== ''
            ? Object.hasOwn(BENCHMARK_LABELS, cleanName)
              ? (BENCHMARK_LABELS[cleanName] as string)
              : humanizeKey(cleanName)
            : arena;
        pushRow({
          label: isArtificialAnalysis
            ? (entryName ?? groupLabel)
            : arena
              ? `${groupLabel} · ${arena} ELO`
              : `${groupLabel} ELO`,
          value: n,
          groupLabel,
          scale,
        });
      }
      continue;
    }
    if (typeof groupValue !== 'object' || groupValue === null) continue;

    let metricCount = 0;
    for (const [metric, raw] of Object.entries(groupValue as Record<string, unknown>)) {
      metricCount += 1;
      if (metricCount > BENCHMARK_ENTRY_CAP) break;
      const n = parseBenchmarkNumber(raw);
      if (n === null) continue;
      if (scale === 'percent100' && (n < 0 || n > 100)) continue;
      const cleanMetric = stripDisplayControls(metric);
      const metricLabel = Object.hasOwn(BENCHMARK_LABELS, cleanMetric)
        ? (BENCHMARK_LABELS[cleanMetric] as string)
        : humanizeKey(cleanMetric);
      pushRow({
        label: isArtificialAnalysis ? metricLabel : `${groupLabel} · ${metricLabel}`,
        value: n,
        groupLabel,
        scale,
      });
    }
  }

  // Mixed sets: AA rows shed their prefix only when the header can carry
  // the attribution (every row AA, see `benchmarksTitle`). When any
  // non-percent100 row exists the header is generic, so AA rows regain
  // `Artificial Analysis ·` — otherwise the only named source on screen
  // would absorb attribution for indices it never published.
  const hasOtherScale = rows.some((row) => row.scale === 'other');
  const attributed = hasOtherScale
    ? rows.map((row) =>
        row.scale === 'percent100' && !row.label.startsWith('Artificial Analysis')
          ? { ...row, label: `Artificial Analysis · ${row.label}` }
          : row
      )
    : rows;

  const percentRows = attributed
    .filter((row) => row.scale === 'percent100')
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  // `filter` preserves creation order, so the other-scale rows stay grouped
  // exactly as the server sent them — never raw-sorted against a percentage.
  const otherRows = attributed.filter((row) => row.scale === 'other');
  return [...percentRows, ...otherRows];
}

/* ------------------------------------------------------------ providers -- */

interface ProviderRow {
  key: string;
  name: string;
  /**
   * The provider routing slug, e.g. `google-vertex/eu`. The *name* is not an
   * identity: `google/gemini-2.5-flash` has seven endpoints of which four are
   * called "Google" and three "Google AI Studio", at two different prices, with
   * no visible way to tell them apart. The tag is the slug you actually put in
   * a request, so it is the only thing that disambiguates them.
   */
  tag: string | null;
  quantization: string | null;
  latency: number | null;
  throughput: number | null;
  status: string | null;
  contextLength: number | null;
  maxCompletionTokens: number | null;
  implicitCaching: boolean;
  /** `null` when OpenRouter did not report it; `false` only on a real "no". */
  toolChoice: boolean | null;
  /** True when this endpoint charges a different rate above a token threshold. */
  hasOverride: boolean;
  /** Effective-direction override chip text, or null when none can be asserted. */
  overrideLabel: string | null;
  /** 0..1 uptime over the trailing 30 minutes (1 day as a fallback), or `null`. */
  uptime: number | null;
  uptimeWindow: '30m' | '1d' | null;
  input: number | null;
  output: number | null;
  /**
   * Input + output per 1M. `null` unless **both** are priced.
   *
   * It used to be `input === null && output === null ? null : (input ?? 0) + (output ?? 0)`,
   * which is the substitution `blendedPerMillion` above documents as a bug: a
   * half-priced endpoint reported a total that silently omitted the missing
   * side, and — because `byPrice` sorts on this — an endpoint with no
   * published input price could sort as the *cheapest* provider on the screen
   * and earn a "Cheapest" chip. Requiring both sides sends a half-priced
   * endpoint to the bottom with the unpriced ones, which is the honest place
   * for a figure the API did not give.
   */
  blended: number | null;
}

/** A positive finite metric, or `null` — for latency/throughput, 0 means "no data". */
function positive(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/**
 * A finite non-negative metric, or `null`. Unlike `positive`, a real `0`
 * survives — for uptime, 0 is the one value the field exists to report, and
 * mapping it to "unknown" made a provider that has been down for the window
 * indistinguishable from one OpenRouter did not measure.
 */
function nonNegative(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/**
 * Uptime is always a percent on the wire (`successful/(successful+error)*100`):
 * every window reads `n/100`, clamped to 0..1. Reading values <=1 as fractions
 * per-window made a near-total outage (30m=0.99%) render as 99% up. `null` —
 * not `0` — is OpenRouter's "not measured" sentinel.
 */
function normalizeUptime(value: number | null | undefined): number | null {
  const n = nonNegative(value);
  if (n === null) return null;
  return Math.min(1, n / 100);
}

/** A non-negative per-1M price, or `null` — a `-1` sentinel bypassing the schema must not price at −$1M. */
function safePricePerMillion(perToken: number | null | undefined): number | null {
  const price = pricePerMillion(perToken);
  return price !== null && price >= 0 && Number.isFinite(price) ? price : null;
}

function toProviderRow(endpoint: ModelEndpoint, index: number): ProviderRow {
  const input = safePricePerMillion(endpoint.pricing?.prompt);
  const output = safePricePerMillion(endpoint.pricing?.completion);
  const uptime30m = normalizeUptime(endpoint.uptime_last_30m);
  const uptime1d = normalizeUptime(endpoint.uptime_last_1d);
  // `strOrNull` admits `''`, which `??` lets straight through to a blank
  // title, an empty React key, and a tappable copy of nothing. Trim-to-null
  // at this boundary; a tag that is not a safe identifier is not copied.
  const rawTag = nonBlank(endpoint.tag);
  const tag = rawTag !== null && isSafeIdentifier(rawTag) ? rawTag : null;
  const name = nonBlank(endpoint.provider_name) ?? nonBlank(endpoint.name) ?? 'Unnamed provider';

  return {
    // Provisional key; `buildProviderRows` guarantees uniqueness (two
    // tagless rows for one provider would otherwise share a key and bleed
    // VendorLogo/CopyableText state across a re-sort).
    key: tag ?? `${name}-${index}`,
    name,
    tag,
    quantization: nonBlank(endpoint.quantization),
    latency: positive(endpoint.latency_last_30m),
    throughput: positive(endpoint.throughput_last_30m),
    status: nonBlank(endpoint.status),
    contextLength: positive(endpoint.context_length),
    maxCompletionTokens: positive(endpoint.max_completion_tokens),
    implicitCaching: endpoint.supports_implicit_caching === true,
    toolChoice: endpoint.supports_tool_choice,
    hasOverride: (endpoint.pricing?.overrides?.length ?? 0) > 0,
    overrideLabel: overrideChipLabel(endpoint, input, output),
    uptime: uptime30m ?? uptime1d,
    uptimeWindow: uptime30m !== null ? '30m' : uptime1d !== null ? '1d' : null,
    input,
    output,
    blended:
      input !== null && output !== null && Number.isFinite(input + output) ? input + output : null,
  };
}

function overrideChipLabel(
  endpoint: ModelEndpoint,
  baseIn: number | null,
  baseOut: number | null
): string | null {
  const overrides = endpoint.pricing?.overrides ?? [];
  if (overrides.length === 0 || baseIn === null || baseOut === null) return null;
  const base = baseIn + baseOut;
  const directions = new Set<'higher' | 'lower' | 'same'>();
  let conditionLabel: string | null = null;
  // The chip's condition word must describe EVERY contributed entry, not
  // just the first: [threshold-higher, clock-lower] rendered "Different
  // rate above 128K tokens", hiding the time-window rate entirely. An
  // entry with no expressible condition (reprices every request) or a
  // second, different condition description conflicts — either way the
  // neutral "(conditional pricing)" wording below is the honest label.
  let conditionConflict = false;
  for (const o of overrides) {
    const inPrice = safePricePerMillion(o.prompt);
    const outPrice = safePricePerMillion(o.completion);
    const requestPrice = readPricingFieldValue(o, 'request');
    const extras = overrideExtraPrices(o);
    const hasRequest = requestPrice !== null && requestPrice >= 0;
    if (inPrice === null && outPrice === null && extras.length === 0 && !hasRequest) continue;
    let contributed = false;
    if (inPrice !== null || outPrice !== null) {
      const eff = (inPrice ?? baseIn) + (outPrice ?? baseOut);
      if (Number.isFinite(eff)) {
        directions.add(Math.abs(eff - base) <= 1e-9 ? 'same' : eff > base ? 'higher' : 'lower');
        contributed = true;
      }
    }
    // Surcharge-only differences count too: an override that doubles only
    // the cache-read price is not the "same rate", and a chip saying so
    // misreported the long-context bill it exists to warn about. Compared
    // on raw wire values against the endpoint's own base field (absent
    // base reads as the no-charge 0 the pricing semantics imply).
    for (const extra of extras) {
      const baseRaw = readPricingFieldValue(endpoint.pricing, extra.key) ?? 0;
      if (extra.value === baseRaw) continue;
      directions.add(extra.value > baseRaw ? 'higher' : 'lower');
      contributed = true;
    }
    if (hasRequest) {
      const baseRaw = readPricingFieldValue(endpoint.pricing, 'request') ?? 0;
      if (requestPrice !== baseRaw) {
        directions.add((requestPrice as number) > baseRaw ? 'higher' : 'lower');
        contributed = true;
      }
    }
    if (!contributed) continue;
    const described = describeOverride(o);
    const thisCondition =
      described === null
        ? null
        : o.min_prompt_tokens !== null &&
            o.min_prompt_tokens > 0 &&
            (o.utc_start === null || o.utc_start === undefined) &&
            (o.utc_end === null || o.utc_end === undefined) &&
            !(Array.isArray(o.utc_days) && o.utc_days.length > 0)
          ? `above ${formatTokens(o.min_prompt_tokens)} tokens`
          : 'at certain times';
    if (thisCondition === null) {
      conditionConflict = true;
    } else if (conditionLabel === null) {
      conditionLabel = thisCondition;
    } else if (conditionLabel !== thisCondition) {
      conditionConflict = true;
    }
  }
  if (directions.size === 0) return null;
  const sharedConditionLabel = conditionConflict ? null : conditionLabel;
  if (directions.size > 1)
    return sharedConditionLabel
      ? `Different rate ${sharedConditionLabel}`
      : 'Different rate (conditional pricing)';
  const only = [...directions][0];
  const dirWord = only === 'higher' ? 'Higher' : only === 'lower' ? 'Lower' : 'Same';
  return sharedConditionLabel
    ? `${dirWord} rate ${sharedConditionLabel}`
    : `${dirWord} rate (conditional pricing)`;
}

/** Provider rows with keys guaranteed unique even for tagless, name-sharing endpoints. */
function buildProviderRows(list: readonly ModelEndpoint[]): ProviderRow[] {
  const seen = new Map<string, number>();
  return list.map((endpoint, index) => {
    const row = toProviderRow(endpoint, index);
    const base = row.tag ?? `${row.name}-${index}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    row.key = count === 1 ? base : `${base}-${count}`;
    return row;
  });
}

/**
 * Cheapest first; an endpoint with no complete published price sorts last, not
 * first. `Infinity - Infinity` is `NaN`, so the comparison is direct rather
 * than a subtraction.
 */
/**
 * Whether two blended prices are the same figure at display precision.
 * Equal mathematical prices with different prompt/completion splits can
 * differ by a float ulp (`0.1e-6 + 2.9e-6` blends to `3.0000000000000004`,
 * `1.5e-6 + 1.5e-6` to exactly `3` — both render `$3`), and strict `===`
 * crowned the exactly-3 row sole `Cheapest`. Comparing the formatted
 * strings keeps the tie test from ever drifting from what is displayed;
 * past `1e21` the formatter switches to a 3-significant-figure exponential
 * under which *distinct* huge values share a string, so there only strict
 * equality counts as a tie.
 */
function sameDisplayPrice(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === b) return true;
  if (Math.abs(a) >= 1e21 || Math.abs(b) >= 1e21) return false;
  return formatPricePer1M(a) === formatPricePer1M(b);
}

function byPrice(a: ProviderRow, b: ProviderRow): number {
  const left = a.blended ?? Number.POSITIVE_INFINITY;
  const right = b.blended ?? Number.POSITIVE_INFINITY;
  // Tiebreak on the routing slug, not the display name: four endpoints can
  // share a name *and* a price, and comparing names returns 0 for all of them,
  // leaving the rows in whatever order the server happened to send. Prices
  // tied at display precision (see `sameDisplayPrice`) tiebreak the same
  // way rather than on a sub-ulp float accident.
  if (left === right || sameDisplayPrice(left, right)) return a.key.localeCompare(b.key);
  return left < right ? -1 : 1;
}

/** Provider cards mount expanded only up to this many by blended price. */
const PROVIDER_CARD_LIMIT = 12;

/**
 * The fixed width of a provider card's right price column: blended figure,
 * its unit caption, and the In/Out lines under it. Fixed (and
 * `flexShrink: 0`) so the column never wraps variably by provider name —
 * the catalog's fixed price column, scaled at large Dynamic Type
 * (`priceColumnWidthForFontScale` precedent) so figures grow the card
 * instead of truncating.
 */
const PROVIDER_PRICE_COLUMN_WIDTH = 116;

/**
 * Cap for the scaled column. Uncapped, the column grows linearly with the
 * font scale (232dp at AX2) inside a fixed card width and crushes the
 * provider name to ~62dp on an iPhone XR — `Google`/`OpenAI` broke
 * mid-word at 32pt bodyStrong. Capping trades the old failure (clipped
 * figures) for wrapped ones: the blended/In/Out lines carry no line cap, so
 * a wide figure at 2x wraps inside the capped column instead of truncating,
 * and the one-line micro caption still fits 168dp at 2x.
 */
const PROVIDER_PRICE_COLUMN_CAP = 168;

function providerPriceColumnWidth(fontScale: number): number {
  return fontScale >= 1.3
    ? Math.min(PROVIDER_PRICE_COLUMN_CAP, Math.ceil(PROVIDER_PRICE_COLUMN_WIDTH * fontScale))
    : PROVIDER_PRICE_COLUMN_WIDTH;
}

/**
 * The chip tone for a wire status. Green is reserved for a live-state claim
 * (and the cheapest-price chip) — every other tag on the card takes the
 * single neutral treatment, so colour on this row keeps meaning exactly
 * two things. Evaluated danger-first, so a negated or
 * degraded compound can never inherit the reserved healthy green by
 * substring: "not operational", "not live" and "live (degraded)" all name a
 * provider that is explicitly *not* healthy. The live test itself is
 * word-boundary (`\blive\b`), so "alive" stays neutral while a legitimate
 * compound like "Live (default)" still reads live.
 */
function providerStatusTone(status: string): 'success' | 'danger' | 'warning' | 'neutral' {
  const s = status.toLowerCase();
  if (
    /down|outage|offline/.test(s) ||
    /\bnot\s+(live|online|operational)\b/.test(s) ||
    /\bnon[-\s]?(live|online|operational)\b/.test(s) ||
    /\bno longer\s+(live|online|operational)\b/.test(s)
  )
    return 'danger';
  if (/degrad/.test(s)) return 'warning';
  if (/\blive\b/.test(s) || /\bonline\b/.test(s) || /\boperational\b/.test(s)) return 'success';
  return 'neutral';
}

/** Sentence-case a wire status (`live` -> `Live`) to match its sibling chips. */
function sentenceCaseStatus(status: string): string {
  const trimmed = status.trim();
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * The price chip for the row at `index` in a price-sorted list: `Cheapest`
 * only when that row is strictly below the next blended price, `Joint
 * cheapest` on every row tied at the lowest price. Awarding the sole-winner
 * chip to the alphabetically-first slug of a tie asserted a winner the data
 * doesn't support. `null` for unpriced rows and for every row past the tie.
 */
function cheapestPriceLabel(rows: readonly ProviderRow[], index: number): string | null {
  const lowest = rows[0]?.blended ?? null;
  if (lowest === null || !Number.isFinite(lowest)) return null;
  const rowPrice = rows[index]?.blended ?? null;
  if (rowPrice === null || !sameDisplayPrice(rowPrice, lowest)) return null;
  const tied = rows.filter(
    (row) => row.blended !== null && sameDisplayPrice(row.blended, lowest)
  ).length;
  return tied > 1 ? 'Joint cheapest' : 'Cheapest';
}

/* --------------------------------------------------------------- screen -- */

/**
 * Every model-only derivation the render below consumes, memoised on the
 * model record: the screen root re-renders per reveal frame, focus/online
 * flip and refresh toggle, and re-deriving the override scans, price-item
 * builders and description pipeline on each of those (and handing
 * `FactCard` fresh `items` identities its `React.memo` could never bail
 * on) was the residual of known #1162. The fontScale-derived
 * `statCellStyle` deliberately stays OUTSIDE this memo in the component so
 * a Dynamic Type change still resizes the stat cells.
 */
function deriveModelDetail(model: Model) {
  const vendor = vendorOf(model.id);
  const inputModalities = stringList(model.architecture?.input_modalities);
  const outputModalities = stringList(model.architecture?.output_modalities);
  const parameters = stringList(model.supported_parameters);
  const efforts = stringList(model.reasoning?.supported_efforts);
  const supportedChips = [
    ...new Set([...parameters, ...efforts.map((effort) => `reasoning:${effort}`)]),
  ];
  // A flat per-request price is already US dollars *per call*. Running it
  // through `pricePerMillion` turned a $0.0005/request fee into "$500.00" on a
  // row whose own caption said the value was per call. (0 of 458 live models
  // set one today, so this is latent — but it is the same wrong-unit class as
  // the web-search bug and it would fire the moment OpenRouter ships one.)
  const requestPrice = readPriceField(model, 'request');
  const extraPrices = PRICE_EXTRAS.flatMap((extra) => {
    const perToken = readPriceField(model, extra.key);
    return perToken !== null && perToken > 0
      ? [{ key: extra.key, label: extra.label, unit: extra.unit, value: perToken }]
      : [];
  });
  const hasWebSearchPrice = extraPrices.some((extra) => extra.key === 'web_search');

  // Conditional rates. 80 of 464 models ship them, and the base rate is then
  // *half* the real price for any request the condition matches — so this is
  // not a footnote, it is the price for the requests that hurt.
  //
  // Three condition shapes exist, and only one of them is a token threshold.
  // The old filter (`min_prompt_tokens > 0`) silently dropped every clock-
  // and day-window entry, which is how an off-peak or weekend rate became
  // invisible: the card said the base rate applied always, when it does not.
  // A priced override with no expressible condition (an unconditional entry,
  // or `min_prompt_tokens: 0`) applies to *every* request — dropping it here
  // would show only the base rates for a model that reprices all of them.
  // Only an entry with no priced side at all is dropped — and "priced" spans
  // every field the schema captures: an entry carrying only a surcharge
  // (cache read doubling above a token threshold, say) reprices those
  // requests exactly as surely as a token-rate entry does.
  const overrides = (Array.isArray(model.pricing?.overrides) ? model.pricing.overrides : []).filter(
    (o) => overrideHasPricedSide(o)
  );
  // Any priced override (token rates or surcharges) qualifies every
  // "free" claim below: matching requests are not free even when the
  // base token rate is $0.
  const hasPricedOverride = overrides.length > 0;
  const overrideRows = overrides.flatMap((o) => {
    const label = describeOverride(o) ?? 'All requests';
    const inPrice = safePricePerMillion(o.prompt);
    const outPrice = safePricePerMillion(o.completion);
    const parts: string[] = [];
    if (inPrice !== null || outPrice !== null) {
      // A missing side inherits the base rate (per OpenRouter's override
      // semantics) — say so, rather than dropping it or rendering $0.00.
      parts.push(
        inPrice === null ? 'in at base rate' : `in ${formatPricePer1M(inPrice)}`,
        outPrice === null ? 'out at base rate' : `out ${formatPricePer1M(outPrice)}`
      );
    }
    // Each carried surcharge that differs from the base field joins the
    // row: the base cache row in the secondary card would otherwise read
    // as if it applied at every request size. (Absent base reads as the
    // no-charge 0 the pricing semantics imply.)
    for (const extra of overrideExtraPrices(o)) {
      const baseRaw = readPriceField(model, extra.key) ?? 0;
      if (extra.value === baseRaw) continue;
      parts.push(`${extra.label}: ${formatExtraPrice(extra.unit, extra.value)}`);
    }
    const requestRaw = readPricingFieldValue(o, 'request');
    if (requestRaw !== null && requestRaw >= 0) {
      const baseRaw = readPriceField(model, 'request') ?? 0;
      if (requestRaw !== baseRaw) {
        parts.push(`Flat rate, per call: ${formatPricePer1M(requestRaw)}`);
      }
    }
    if (parts.length === 0) return [];
    return [{ label, value: parts.join(' · ') }];
  });
  // Only a token-threshold override makes "the base rate applies below this"
  // a true sentence. A clock- or day-window override has no threshold, and
  // claiming one would describe a limit the model does not have.
  const thresholdOverrides = overrides.filter(
    (o) => o.min_prompt_tokens !== null && o.min_prompt_tokens > 0
  );
  const lowestThreshold = thresholdOverrides.length
    ? Math.min(...thresholdOverrides.map((o) => o.min_prompt_tokens as number))
    : null;
  // The strong claim ("a higher rate applies at or above it") is only true
  // when the minimum-threshold entry carries no other condition: an entry
  // applies only when ALL its conditions match, so a threshold+clock entry
  // does not raise the rate above the threshold outside its window.
  // A separate priced clock/day entry reprices requests at EVERY size
  // inside its window — including at/below the threshold — so the strong
  // "Base rate …; a higher rate applies above it" clause is false beside
  // one even when the threshold entry itself is condition-free. Any such
  // entry defeats the strong clause (and with it the direction assertion
  // below, which is gated on this flag), falling back to the neutral
  // "when no other condition applies" wording.
  const hasClockOrDayPricedOverride = overrides.some(
    (o) =>
      (o.utc_start !== null && o.utc_start !== undefined) ||
      (o.utc_end !== null && o.utc_end !== undefined) ||
      (Array.isArray(o.utc_days) && o.utc_days.length > 0)
  );
  const lowestThresholdIsUnconditional =
    lowestThreshold !== null &&
    !hasClockOrDayPricedOverride &&
    thresholdOverrides.some(
      (o) =>
        o.min_prompt_tokens === lowestThreshold &&
        (o.utc_start === null || o.utc_start === undefined) &&
        (o.utc_end === null || o.utc_end === undefined) &&
        (!Array.isArray(o.utc_days) || o.utc_days.length === 0)
    );
  // `safePricePerMillion`, not raw `pricePerMillion`: a `-1` "not priced"
  // sentinel (or any negative) bypassing the schema must read as unavailable,
  // never as −$1,000,000. Blended is derived from the two safe sides — both
  // present or neither — exactly as `toProviderRow` derives it.
  const prompt = safePricePerMillion(model.pricing?.prompt);
  const completion = safePricePerMillion(model.pricing?.completion);
  const blended =
    prompt !== null && completion !== null && Number.isFinite(prompt + completion)
      ? prompt + completion
      : null;

  // One caption string, assembled here so the conditional sentences cannot
  // drift apart in JSX: the threshold sentence only when a token-threshold
  // override makes it true, and the web-search sentence only for the models
  // that actually carry a web_search price (most do not).
  const hasThresholdPrice = thresholdOverrides.some((o) => overrideHasPricedSide(o));
  // An unconditional priced override (no expressible condition at all)
  // reprices *every* request, so there is no "base rate below a threshold"
  // for the caption to name — the prefix below is gated off entirely then.
  const hasUnconditionalPricedOverride = overrides.some((o) => describeOverride(o) === null);
  // "Free at base rate" is only true when a priced override exists but none
  // is unconditional (#9, the catalog twin): an unconditional priced override
  // reprices *every* request, so no request pays the $0 base rate and the
  // Free claim is dropped outright below (chip and Price stat alike).
  const freeAtBaseRate = hasPricedOverride && !hasUnconditionalPricedOverride;
  // Direction is only asserted after comparing the effective override price
  // (missing side inherits base) with the base blended price — a cheaper
  // threshold override must not be captioned "a higher rate applies".
  // Scoped to the entries the caption actually describes: the
  // condition-free entries at the lowest threshold, and only when such an
  // entry makes the unconditional clause available (otherwise the caption
  // uses its neutral clause and no direction is asserted at all). Token
  // prices alone do not decide it — the provider chip's accounting
  // (`overrideChipLabel`) folds surcharge/request sides in too, and an
  // override at base token rates whose cache-read doubles must not be
  // captioned "the same rate applies above it" directly above its own
  // override row showing the differing surcharge. Any disagreement among
  // the sides defaults to "a different rate may apply above it".
  const thresholdDirection: 'higher' | 'lower' | 'same' | 'different' | null =
    ((): typeof thresholdDirection => {
      if (
        lowestThreshold === null ||
        !lowestThresholdIsUnconditional ||
        prompt === null ||
        completion === null
      )
        return null;
      const base = prompt + completion;
      const dirs = new Set<string>();
      for (const o of thresholdOverrides) {
        if (o.min_prompt_tokens !== lowestThreshold) continue;
        // Condition-free only: a threshold+clock entry does not apply above
        // the threshold outside its window, so it cannot ground the claim.
        if (
          (o.utc_start !== null && o.utc_start !== undefined) ||
          (o.utc_end !== null && o.utc_end !== undefined) ||
          (Array.isArray(o.utc_days) && o.utc_days.length > 0)
        )
          continue;
        const pIn = safePricePerMillion(o.prompt);
        const pOut = safePricePerMillion(o.completion);
        if (pIn !== null || pOut !== null) {
          const eff = (pIn ?? prompt) + (pOut ?? completion);
          if (Number.isFinite(eff)) {
            dirs.add(Math.abs(eff - base) <= 1e-9 ? 'same' : eff > base ? 'higher' : 'lower');
          }
        }
        for (const extra of overrideExtraPrices(o)) {
          const baseRaw = readPriceField(model, extra.key) ?? 0;
          if (extra.value === baseRaw) continue;
          dirs.add(extra.value > baseRaw ? 'higher' : 'lower');
        }
        const requestRaw = readPricingFieldValue(o, 'request');
        if (requestRaw !== null && requestRaw >= 0) {
          const baseRaw = readPriceField(model, 'request') ?? 0;
          if (requestRaw !== baseRaw) dirs.add(requestRaw > baseRaw ? 'higher' : 'lower');
        }
      }
      if (dirs.size === 0) return null;
      if (dirs.size > 1) return 'different';
      return [...dirs][0] as 'higher' | 'lower' | 'same';
    })();
  const thresholdRateClause =
    thresholdDirection === 'higher'
      ? 'a higher rate applies above it'
      : thresholdDirection === 'lower'
        ? 'a lower rate applies above it'
        : thresholdDirection === 'same'
          ? 'the same rate applies above it'
          : 'a different rate may apply above it';
  // The "Base rate…" prefix asserts the figures above ARE the base rate, so
  // it needs both base sides priced (a `Not priced` stat cannot be captioned
  // as the base rate) and no unconditional override repricing every request.
  const showBaseRatePrefix =
    lowestThreshold !== null &&
    hasThresholdPrice &&
    prompt !== null &&
    completion !== null &&
    !hasUnconditionalPricedOverride;
  const pricingCaption = `${
    showBaseRatePrefix
      ? lowestThresholdIsUnconditional
        ? `Base rate, for requests at or below ${formatTokens(lowestThreshold)} prompt tokens; ${thresholdRateClause}. `
        : `Base rate, for requests at or below ${formatTokens(lowestThreshold)} prompt tokens when no other condition applies. `
      : 'List rates, before provider routing. '
  }${
    hasWebSearchPrice ? 'Web search is a flat fee per call. ' : ''
  }The figures OpenRouter actually bills may differ — a listed rate is a list price, and the rate charged depends on the account and routing in effect.`;

  // Surcharges and conditional rates, demoted below the Input/Output/Blended
  // stat row that carries the comparison a reader came for.
  const secondaryPriceItems = [
    ...overrideRows,
    ...extraPrices.map((row) => ({
      label: row.label,
      // The unit travels with the row, so a per-call fee is never multiplied
      // by a million on its way to a "per 1M tokens" card.
      value:
        row.unit === 'call'
          ? formatPricePer1M(row.value)
          : formatPricePer1M(pricePerMillion(row.value)),
    })),
    ...(requestPrice !== null && requestPrice > 0
      ? [{ label: 'Flat rate, per call', value: formatPricePer1M(requestPrice) }]
      : []),
  ];

  // Capability rows for facts the API actually reported. An unknown field is
  // omitted, not rendered as a `Not stated` row that widens the card with
  // non-information; every omission is named once in a trailing caption.
  const unsetCapabilityLabels: string[] = [];
  if (!(model.context_length !== null && model.context_length > 0))
    unsetCapabilityLabels.push('context window');
  if (!(model.top_provider?.max_completion_tokens && model.top_provider.max_completion_tokens > 0))
    unsetCapabilityLabels.push('max output tokens');
  if (inputModalities.length === 0) unsetCapabilityLabels.push('input');
  if (outputModalities.length === 0) unsetCapabilityLabels.push('output');

  // Non-string seed shapes (a numeric effort, an object tokenizer from a
  // mocked or future source) must omit the row, never reach `Text` as a
  // non-string child — `nonBlank` narrows each to a usable string or null.
  const tokenizer = nonBlank(model.architecture?.tokenizer);
  const instructType = nonBlank(model.architecture?.instruct_type);
  const defaultEffort = nonBlank(model.reasoning?.default_effort);

  const capabilityItems = [
    ...(model.context_length !== null && model.context_length > 0
      ? [{ label: 'Context window', value: formatTokens(model.context_length) }]
      : []),
    ...(model.top_provider?.max_completion_tokens && model.top_provider.max_completion_tokens > 0
      ? [
          {
            label: 'Max output tokens',
            value: formatTokens(model.top_provider.max_completion_tokens),
          },
        ]
      : []),
    ...(inputModalities.length > 0 ? [{ label: 'Input', value: inputModalities.join(', ') }] : []),
    ...(outputModalities.length > 0
      ? [{ label: 'Output', value: outputModalities.join(', ') }]
      : []),
    ...(tokenizer ? [{ label: 'Tokenizer', value: tokenizer }] : []),
    ...(instructType ? [{ label: 'Instruct type', value: instructType }] : []),
    // An ISO date string (`"2026-02-16"`), rendered through the shared day
    // formatter. The old `> 0` guard compared a date against a number, which
    // is `false` for every one of them — so 180 of 464 models that do report
    // a cutoff were rendering no row at all.
    ...(model.knowledge_cutoff && formatCalendarDay(model.knowledge_cutoff) !== '—'
      ? [{ label: 'Knowledge cutoff', value: formatCalendarDay(model.knowledge_cutoff) }]
      : []),
    ...(model.top_provider?.is_moderated !== null && model.top_provider?.is_moderated !== undefined
      ? [
          {
            label: 'Moderated',
            value: model.top_provider.is_moderated ? 'Yes' : 'No',
          },
        ]
      : []),
    ...(model.reasoning?.mandatory
      ? [{ label: 'Reasoning', value: 'Always on — cannot be turned off' }]
      : []),
    ...(defaultEffort ? [{ label: 'Default effort', value: defaultEffort }] : []),
  ];

  // The one verbatim server string on this screen: strip the display-
  // control/BiDi class (preserving the prose line breaks a description
  // legitimately carries) and cap generously at 8192 code points, so a
  // spoofed or multi-megabyte description cannot reorder its own sentence
  // or dominate layout/restore. The schema-boundary version of this bound
  // (which also stops whole-string retention in the persisted catalog)
  // rides in spillover; this render-side bound holds regardless.
  const cleanedDescription =
    typeof model.description === 'string' ? stripDisplayControls(model.description).trim() : '';
  const description = cleanedDescription !== '' ? capCodePoints(cleanedDescription, 8192) : null;
  return {
    vendor,
    parameters,
    efforts,
    supportedChips,
    requestPrice,
    extraPrices,
    hasPricedOverride,
    hasUnconditionalPricedOverride,
    freeAtBaseRate,
    prompt,
    completion,
    blended,
    pricingCaption,
    secondaryPriceItems,
    unsetCapabilityLabels,
    capabilityItems,
    description,
  };
}

export default function ModelDetailScreen() {
  const theme = useTheme();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const rawId = Array.isArray(params.id) ? params.id[0] : params.id;
  const decodedId = useMemo(() => decodeModelId(rawId ?? ''), [rawId]);
  // A malformed deep-linked id is never fetched, keyed, echoed, or copied:
  // it renders the generic not-found surface below with no raw echo.
  const hasInvalidModelId = decodedId !== '' && !isSafeIdentifier(decodedId);
  const modelId = hasInvalidModelId ? '' : decodedId;

  const modelQuery = useModel(modelId || null);
  const endpointsQuery = useModelEndpoints(modelId || null);
  const online = useIsOnline();
  // Persisted-catalog restore still in flight (#4, the Models twin): while
  // unsettled, "pending + offline + no data" on a deep-linked detail may
  // just mean the stored catalog has not hydrated yet, so the offline
  // branches below wait for it (the existing loading/skeleton surfaces)
  // instead of flashing a confident "You are offline." over a model that
  // appears seconds later with no action from the reader.
  const restoreSettled = useSyncExternalStore(
    subscribePublicRestoreSettled,
    getPublicRestoreSettled,
    getPublicRestoreSettled
  );
  // One shared font-scale subscription at the root (#1): the stat-cell
  // flexBasis and the provider price-column width below derive from it as
  // props, so a mid-session Dynamic Type change resizes both exactly once
  // (the Cells/cards re-render on the new primitive) instead of the old
  // one-shot PixelRatio reads, which never resized until
  // a remount. The logos likewise omit both focus/online signals (#0):
  // `VendorLogoWithIcons` then routes to its signalling wrapper, so a
  // focus/online flip re-renders only the logo leaves, never the header or
  // every `ProviderCard` above them.
  const fontScale = useDisplayFontScale();
  // Offline-safe pull-to-refresh (the house latch): TanStack pauses an
  // offline refetch (`isFetching` false, promise unsettled until reconnect),
  // so `isRefetching` alone reads false and the gesture dismisses instantly
  // with no feedback. The latch stays up until `settleOrPaused` reports the
  // refetches settled *or paused*; the provider-icons query is invalidated
  // alongside (#16) so a transient icons failure is re-asked on pull.
  const queryClient = useQueryClient();
  // One icons observer for the whole screen, handed to every logo rather
  // than each ProviderCard subscribing itself. Gated on the endpoints
  // having arrived — the first real consumer is the ProviderCard logos —
  // mirroring the Models tab's warm gate: at a cold mount nothing above
  // the fold needs the live map (the header logo resolves through the
  // static author table with the empty map), and firing the
  // all-providers read in parallel with the model+endpoints reads during
  // the push transition was a third request on a slow radio for a
  // below-the-fold decoration. The single observer also carries the
  // read's error (swallowed by design for display — a logo is
  // decoration) so the refresh gate and `refreshDisabledUntil` below can
  // honour the icons read's Retry-After cooldown alongside the
  // model/endpoints reads, and its success stamp for every logo's
  // failed-URI `retryKey`.
  const {
    icons: providerIcons,
    dataUpdatedAt: providerIconsUpdatedAt,
    error: iconsError,
  } = useProviderIconsWithMeta(endpointsQuery.data !== undefined);
  // The stamp every logo actually sees (#1, the Models twin): gated through
  // `resolveIconsRetryEpoch`, so a successful refetch returning the same
  // map (the steady-state pull) does not bust every `ProviderCard` memo on
  // its way to the logos' `retryKey` and reset every logo's failed-URI
  // state. The epoch advances on a map change or an error → success
  // recovery — the two cases a logo retry can help.
  const [iconsRetryEpoch, setIconsRetryEpoch] = useState(providerIconsUpdatedAt);
  const prevIconsRetryRef = useRef<IconsRetryState>({
    icons: providerIcons,
    hasError: iconsError != null,
    epoch: providerIconsUpdatedAt,
  });
  useEffect(() => {
    const prev = prevIconsRetryRef.current;
    const next = {
      icons: providerIcons,
      hasError: iconsError != null,
      epoch: providerIconsUpdatedAt,
    };
    prevIconsRetryRef.current = next;
    const resolved = resolveIconsRetryEpoch(prev, next);
    setIconsRetryEpoch((current) => (current === resolved ? current : resolved));
  }, [providerIcons, iconsError, providerIconsUpdatedAt]);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);
  const handleRefresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    // In-handler Retry-After gate (the Models pattern): disabling the
    // pull/Retry callers alone leaves hand-rolled retry paths live, so the
    // handler itself refuses while any read it re-asks (model, endpoints,
    // or the invalidated icons read) is inside its server-named wait.
    // Re-hammering a 429 can extend the lockout.
    if (modelQuery.error && retryAfterRemainingMs(toApiError(modelQuery.error)) > 0) return;
    if (endpointsQuery.error && retryAfterRemainingMs(toApiError(endpointsQuery.error)) > 0) return;
    if (iconsError && retryAfterRemainingMs(toApiError(iconsError)) > 0) return;
    refreshInFlightRef.current = true;
    setManualRefreshing(true);
    try {
      await settleOrPaused(queryClient, [
        modelQuery.refetch(),
        endpointsQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: queryKeys.providerIcons() }),
      ]);
    } finally {
      refreshInFlightRef.current = false;
      setManualRefreshing(false);
    }
  }, [queryClient, modelQuery, endpointsQuery, iconsError]);
  // The later of the three reads this screen's refresh re-asks (model,
  // endpoints, provider icons) Retry-After deadlines, so every pull
  // control disables until the last wait retires itself; `undefined` when
  // no read named a wait. The boolean twin gates the hand-rolled Try again
  // buttons and PartialNotice retries at render time.
  const refreshDisabledUntil =
    Math.max(
      modelQuery.error ? (toApiError(modelQuery.error).retryAfterUntil ?? 0) : 0,
      endpointsQuery.error ? (toApiError(endpointsQuery.error).retryAfterUntil ?? 0) : 0,
      iconsError ? (toApiError(iconsError).retryAfterUntil ?? 0) : 0
    ) || undefined;
  // Self-retiring wake at the deadline (the Models `nowTick` pattern,
  // Screen's own wake shape): `refreshWaiting` below is computed from a
  // clock, but nothing re-renders this root when the wait expires — the
  // queries' own Retry-After timers only refetch when stale, so with
  // fresh retained data they fire nothing at the deadline and every
  // hand-rolled Try again stayed disabled indefinitely while pull (gated
  // in-handler + by Screen's wake) worked again. One timeout straight to
  // `refreshDisabledUntil` re-renders the root exactly once, at expiry.
  const [refreshWaitNow, setRefreshWaitNow] = useState(() => Date.now());
  useEffect(() => {
    if (refreshDisabledUntil === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = refreshDisabledUntil - Date.now();
      if (remaining <= 0) {
        setRefreshWaitNow(Date.now());
        return;
      }
      // Cap the sleep (`setTimeout` overflows past ~24.8 days) and let the
      // next wake recompute, exactly as Screen's wake does.
      timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [refreshDisabledUntil]);
  const refreshWaiting =
    (modelQuery.error !== null &&
      modelQuery.error !== undefined &&
      retryAfterRemainingMs(toApiError(modelQuery.error), refreshWaitNow) > 0) ||
    (endpointsQuery.error !== null &&
      endpointsQuery.error !== undefined &&
      retryAfterRemainingMs(toApiError(endpointsQuery.error), refreshWaitNow) > 0) ||
    (iconsError !== null &&
      iconsError !== undefined &&
      retryAfterRemainingMs(toApiError(iconsError), refreshWaitNow) > 0);
  const model = modelQuery.data;
  // `providerIcons` comes from the single `useProviderIconsWithMeta`
  // observer above, and every logo's failed-URI key (`retryKey`) sees the
  // gated `iconsRetryEpoch` derived from its success stamp there: a
  // pull-to-refresh that re-reads the same URLs after a transient failure
  // re-enables them in place (error → success advances the epoch), while a
  // steady-state refetch with an identical map leaves every mounted tile
  // — and every `ProviderCard` memo — alone, not leaves them on their
  // initials until a reconnect or relaunch.
  // Incremental reveal: each press mounts at most one more page of cards, so
  // a 60-endpoint model never commits 800+ views in a single tap. The next
  // frame is scheduled from the effect body with a pure updater — never as
  // a side effect inside `setRevealedCount`, which StrictMode/concurrent
  // rendering may invoke twice, orphaning loops the single cleanup handle
  // cannot cancel.
  const [revealedCount, setRevealedCount] = useState(PROVIDER_CARD_LIMIT);
  const [revealTarget, setRevealTarget] = useState(PROVIDER_CARD_LIMIT);
  React.useEffect(() => {
    if (revealedCount >= revealTarget) return;
    let raf = 0;
    raf = requestAnimationFrame(() => {
      setRevealedCount((c) => Math.min(revealTarget, c + 4));
    });
    return () => cancelAnimationFrame(raf);
  }, [revealTarget, revealedCount]);
  const [prevModelId, setPrevModelId] = useState(modelId);
  if (prevModelId !== modelId) {
    setPrevModelId(modelId);
    setRevealedCount(PROVIDER_CARD_LIMIT);
    setRevealTarget(PROVIDER_CARD_LIMIT);
  }

  const providers = useMemo(() => {
    const list = endpointsQuery.data ?? [];
    return buildProviderRows(list).sort(byPrice);
  }, [endpointsQuery.data]);
  const visibleProviders = providers.slice(0, Math.min(revealedCount, 36));
  const hiddenProviderCount = providers.length - visibleProviders.length;
  // Cheapest-price labels precomputed once per providers list: the reveal
  // loop steps `revealedCount` per animation frame at the screen root, and
  // filtering every row per card per step re-derived the same tie count
  // up to 36 times per frame.
  const priceLabels = useMemo(
    () => providers.map((_, index) => cheapestPriceLabel(providers, index)),
    [providers]
  );
  // Rank -> mounted head node, for the reveal-focus effect. Held in state
  // (never reassigned, only mutated by ref callbacks) rather than a ref so
  // stable per-rank callbacks can be handed to memoized ProviderCards
  // during render without ref access in the render body.
  const [providerHeadRefs] = useState(() => new Map<number, View | null>());
  const [providerHeadRefFns] = useState(() => new Map<number, (node: View | null) => void>());
  const headRefFor = useCallback(
    (index: number) => {
      let fn = providerHeadRefFns.get(index);
      if (!fn) {
        fn = (node: View | null) => {
          if (node) providerHeadRefs.set(index, node);
          else providerHeadRefs.delete(index);
        };
        providerHeadRefFns.set(index, fn);
      }
      return fn;
    },
    [providerHeadRefFns, providerHeadRefs]
  );

  // Reveal focus (house idiom, keys/connect): iOS moves accessibility
  // focus to the first newly revealed card head as soon as that rank mounts
  // (or, on collapse, the last card left standing). Android/web cannot use
  // `setAccessibilityFocus` (an empty stub there in RN 0.86), so they are
  // announced to once the reveal settles at its target — and web also
  // DOM-focuses the head. Settling first is what keeps the 36-cap
  // Button→link swap from unmounting the focused button out from under
  // the reader before focus has somewhere to land. A rank the settled
  // list never reaches is cleared rather than left armed to fire on some
  // later, unrelated length change.
  // The pending rank is stamped with the model it was set for: a rank set
  // under model A must never fire on model B's list after an in-place
  // navigation, so the effect drops (and clears) a foreign stamp.
  const pendingFocusRankRef = useRef<{ rank: number; modelId: string } | null>(null);
  useEffect(() => {
    const pending = pendingFocusRankRef.current;
    if (pending === null) return;
    if (pending.modelId !== modelId) {
      pendingFocusRankRef.current = null;
      return;
    }
    const rank = pending.rank;
    const settled = revealedCount >= revealTarget;
    if (visibleProviders.length > rank && (Platform.OS === 'ios' || settled)) {
      const node = providerHeadRefs.get(rank);
      if (node) {
        pendingFocusRankRef.current = null;
        if (Platform.OS === 'ios') {
          const handle = findNodeHandle(node);
          const target = handle ?? node;
          if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
        } else {
          // `setAccessibilityFocus` is an empty stub on Android and in
          // react-native-web (RN 0.86), so calling it there moved nothing
          // while stranding focus when the 36-cap unmounted the button.
          // Android gets the announcement (the Show-fewer precedent); web
          // additionally DOM-focuses the head (tabIndex -1, the Sheet /
          // Disclosure precedent) so keyboard and SR focus actually land.
          if (Platform.OS === 'web') {
            try {
              const el = findNodeHandle(node) as unknown as { focus?: () => void } | null;
              el?.focus?.();
            } catch {
              // The announcement below still ran; DOM focus is best-effort.
            }
          }
          announce(`Showing ${visibleProviders.length} of ${providers.length} providers`);
        }
        return;
      }
    }
    if (settled) pendingFocusRankRef.current = null;
  }, [
    visibleProviders.length,
    revealedCount,
    revealTarget,
    modelId,
    providers.length,
    providerHeadRefs,
  ]);

  // Model-only derivations memoised on the model record (see
  // `deriveModelDetail`): placed with the other hooks, before the early
  // returns, so reveal/focus/manual-refresh re-renders of the root reuse
  // the item arrays instead of rebuilding them (and defeating
  // `React.memo(FactCard)` with fresh identities) on every frame.
  const derived = useMemo(() => (model ? deriveModelDetail(model) : null), [model]);
  const benchmarkData = useMemo(() => benchmarkRows(model?.benchmarks), [model?.benchmarks]);
  const benchmarks = useMemo(() => benchmarkData.slice(0, BENCHMARK_LIMIT), [benchmarkData]);
  const benchmarkOverflow = Math.max(0, benchmarkData.length - BENCHMARK_LIMIT);

  if (hasInvalidModelId) {
    return (
      <Screen testID="model-detail-screen">
        <Stack.Screen options={{ title: 'Model' }} />
        <EmptyState
          title="This model is not in the catalog"
          body="OpenRouter has no public entry for this id. The id may be malformed, or the variant may have been retired."
        />
      </Screen>
    );
  }

  if (!modelId) {
    return (
      <Screen testID="model-detail-screen">
        <Stack.Screen options={{ title: 'Model' }} />
        <EmptyState
          title="No model selected"
          body="Open a model from the catalog to see its pricing, capabilities and providers."
        />
      </Screen>
    );
  }

  if (
    !model &&
    restoreSettled &&
    isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online)
  ) {
    return (
      <Screen
        testID="model-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || modelQuery.isRefetching}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={
          Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt) > 0
            ? formatLastUpdated(Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt))
            : undefined
        }
      >
        <Stack.Screen options={{ title: vendorOf(modelId) || modelId }} />
        <ErrorState
          announceOnMount
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={() => void modelQuery.refetch()}
          busy={modelQuery.isFetching}
          paused={modelQuery.fetchStatus === 'paused'}
        />
      </Screen>
    );
  }

  // `typeof` before `.trim()`: a non-string `name` from a mocked or future
  // source must fall back, never crash the title — the same guard
  // `modelDisplayName` needs at its own `.trim()` call site.
  const safeModelName = typeof model?.name === 'string' ? model.name.trim() : '';
  const detailTitle = safeModelName !== '' ? safeModelName : vendorOf(modelId) || modelId;
  const detailHeader = <Stack.Screen options={{ title: detailTitle }} />;
  if (!model && modelQuery.isPending) {
    return (
      <Screen
        testID="model-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || modelQuery.isRefetching}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={
          Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt) > 0
            ? formatLastUpdated(Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt))
            : undefined
        }
      >
        {detailHeader}
        <SkeletonPulse style={{ gap: theme.spacing.md }}>
          <SkeletonStats count={3} />
          <SkeletonList rows={4} accessibilityLabel={null} />
          <SkeletonList rows={3} accessibilityLabel={null} />
        </SkeletonPulse>
      </Screen>
    );
  }

  if (!model) {
    const apiError = modelQuery.error ? toApiError(modelQuery.error) : null;
    // A server-settled answer (404 or generic failure) can be re-asked in
    // place: pull-to-refresh plus Try again. (The malformed-id and
    // no-selection surfaces above stay bare — retrying those is pointless.)
    const notFoundAction = (
      <Button
        variant="secondary"
        size="sm"
        label="Try again"
        onPress={() => void handleRefresh()}
        loading={manualRefreshing || modelQuery.isFetching}
        disabled={modelQuery.fetchStatus === 'paused' || refreshWaiting}
        accessibilityHint="Asks OpenRouter for this model again"
      />
    );
    return (
      <Screen
        testID="model-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || modelQuery.isRefetching}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={
          Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt) > 0
            ? formatLastUpdated(Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt))
            : undefined
        }
      >
        <Stack.Screen options={{ title: vendorOf(modelId) || modelId }} />
        {apiError && apiError.kind === 'not_found' ? (
          <EmptyState
            title="This model is not in the catalog"
            body={`OpenRouter has no public entry for “${modelId}”. The id may have changed, or the variant may have been retired.`}
            action={notFoundAction}
          />
        ) : modelQuery.error ? (
          <ErrorState
            announceOnMount
            error={apiError as ApiError}
            onRetry={() => void modelQuery.refetch()}
            // `ErrorState` renders its own retry only when retryable
            // (States.tsx), so a parse/not_found/bad_request first-load
            // failure showed no remedy at all (#14) — carry the manual
            // Try again the 404 branch above renders, for exactly those.
            remedyAction={
              apiError && !apiError.retryable ? (
                <Button
                  label="Try again"
                  variant="secondary"
                  onPress={() => void modelQuery.refetch()}
                  loading={modelQuery.isFetching}
                  disabled={modelQuery.fetchStatus === 'paused' || refreshWaiting}
                />
              ) : undefined
            }
            busy={modelQuery.isFetching}
            paused={modelQuery.fetchStatus === 'paused'}
          />
        ) : (
          <EmptyState
            title="This model is not in the catalog"
            body={`OpenRouter has no public entry for “${modelId}”. The id may have changed, or the variant may have been retired.`}
            action={notFoundAction}
          />
        )}
      </Screen>
    );
  }

  // A settled 404 outranks retained data (catalog-seeded or a previously
  // successful fetch): the model was removed upstream, and rendering its
  // stale pricing forever behind a generic "Couldn't refresh" would present
  // a retired model as merely-fresh. `isPending` excludes the
  // placeholder-seeded first frame, where no fetch has settled yet.
  if (
    modelQuery.isError &&
    !modelQuery.isPending &&
    modelQuery.error &&
    toApiError(modelQuery.error).kind === 'not_found'
  ) {
    return (
      <Screen
        testID="model-detail-screen"
        onRefresh={handleRefresh}
        refreshing={manualRefreshing || modelQuery.isRefetching}
        refreshDisabledUntil={refreshDisabledUntil}
        refreshTitle={
          Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt) > 0
            ? formatLastUpdated(Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt))
            : undefined
        }
      >
        <Stack.Screen options={{ title: vendorOf(modelId) || modelId }} />
        <EmptyState
          title="This model is not in the catalog"
          body={`OpenRouter has no public entry for “${modelId}”. The id may have changed, or the variant may have been retired.`}
          action={
            <Button
              variant="secondary"
              size="sm"
              label="Try again"
              onPress={() => void handleRefresh()}
              loading={manualRefreshing || modelQuery.isFetching}
              disabled={modelQuery.fetchStatus === 'paused' || refreshWaiting}
              accessibilityHint="Asks OpenRouter for this model again"
            />
          }
        />
      </Screen>
    );
  }

  const derivedModel = derived as NonNullable<typeof derived>;
  const {
    vendor,
    parameters,
    efforts,
    supportedChips,
    requestPrice,
    extraPrices,
    hasUnconditionalPricedOverride,
    freeAtBaseRate,
    prompt,
    completion,
    blended,
    pricingCaption,
    secondaryPriceItems,
    unsetCapabilityLabels,
    capabilityItems,
    description,
  } = derivedModel;
  // Large-type scaling for the stat cells (the `Segmented` /
  // `priceColumnWidthForFontScale` precedent): the flat 88dp `flexBasis`
  // does not scale, so title2 values (`Not priced`, `$15.00`) overflow it
  // at 1.3x–2x Dynamic Type — the basis grows with the font scale instead.
  // Derived from the root `useDisplayFontScale()` subscription (#1), outside
  // the `[model]` memo above, so a mid-session Dynamic Type change resizes
  // the cells (and, via `scaledPriceColumnWidth` passed as a prop, every
  // provider card) even when the model record is unchanged — the old
  // one-shot PixelRatio reads never did.
  const statCellStyle = [
    styles.statCell,
    fontScale >= 1.3 ? { flexBasis: Math.ceil(88 * fontScale) } : null,
  ];
  const scaledPriceColumnWidth = providerPriceColumnWidth(fontScale);
  // Large-type uncapping (#172 residual): at 1.3x+ the capped price column
  // leaves the provider name/meta ~89dp on a 360dp phone, where a 2-line
  // cap still ellipsises the meta string and long names mid-word (and
  // benchmark labels at AX sizes). The cards lift the cap entirely at
  // large type and grow in the ScrollView instead of truncating decision
  // data — the catalog row's `largeType` precedent.
  const largeType = fontScale >= 1.3;
  // AA rows shed their prefix only when every row is AA (the header then
  // carries the name); in a mixed set `benchmarkRows` prefixes them, since
  // the header is generic there.
  const benchmarksTitle =
    benchmarkData.length > 0 &&
    benchmarkData.every((row) => row.groupLabel === 'Artificial Analysis')
      ? 'Artificial Analysis benchmarks'
      : 'Benchmarks';

  // The canonical (“base”) slug is the upstream model this variant derives
  // from. It is labelled as such — never the unexplained word “canonical” —
  // and, like the routing id above it, it is copyable rather than a
  // one-line truncation the reader cannot recover. An unsafe slug (the
  // schema admits any string) is shown selectable instead of copied.
  const baseSlug =
    model.canonical_slug && model.canonical_slug !== model.id ? model.canonical_slug : null;
  const pageUrl = modelPageUrl(model.id);
  const openModelPage = () => {
    // The failure announcement names host+path, not the bare host: "go to
    // openrouter.ai yourself" dropped the model the reader was trying to
    // reach, and finding it again from the homepage is the whole errand.
    if (pageUrl) void openExternalOrSay(pageUrl, announce, pageUrl.replace(/^https?:\/\//, ''));
  };
  // A settled endpoints 404 (see the providers section): the server
  // answered with an error, not an empty list, whatever data an earlier
  // fetch retained.
  const endpointsNotFound =
    endpointsQuery.isError &&
    !endpointsQuery.isPending &&
    !!endpointsQuery.error &&
    toApiError(endpointsQuery.error).kind === 'not_found';
  // The endpoints read's error, normalised once (#14): its first-load
  // `ErrorState` below carries the same manual Try again remedy as the
  // model branch when the kind is non-retryable.
  const endpointsApiError = endpointsQuery.error ? toApiError(endpointsQuery.error) : null;

  // The no-endpoints surface, shared by the settled-404 and genuinely-empty
  // branches (which say different things): on a 404 the server returned an
  // error, not an empty list, and retained rows from an earlier fetch must
  // not mask it. A retained *empty* list whose refresh failed carries the
  // PartialNotice above it instead of silently presenting the empty answer
  // as fresh. Either way the reader can re-ask in place — Try again, or
  // pull-to-refresh / the web Refresh, which re-reads endpoints.
  const renderProvidersEmptySurface = (notFound: boolean) => (
    <>
      {/* Always mounted (renders null while healthy): mounting only on
          `isError` seeded the notice's transition ref with the failure
          already present, so a native screen reader heard nothing when a
          refresh behind the retained empty list failed. The deadline is
          passed through so the notice retires its own disabled state. */}
      <PartialNotice
        failedCount={!notFound && endpointsQuery.isError ? 1 : 0}
        noun="refresh"
        onRetry={() => void handleRefresh()}
        busy={endpointsQuery.isFetching}
        paused={endpointsQuery.fetchStatus === 'paused'}
        disabledUntil={refreshDisabledUntil}
      />
      <Surface level="base" padding={theme.spacing.lg}>
        <Text variant="bodyStrong">No providers published</Text>
        <Text variant="callout" tone="secondary" style={styles.paragraphTop}>
          {notFound
            ? "OpenRouter could not find this model's endpoint list — it may have been retired — so the app cannot compare providers here."
            : 'OpenRouter returned no endpoint list for this model, so the app cannot compare providers.'}{' '}
          {pageUrl
            ? 'The live provider list and its pricing are on the model page at openrouter.ai. '
            : ''}
          Pull to refresh to ask again.
        </Text>
        <View style={styles.providerSurfaceActions}>
          <Button
            variant="secondary"
            size="sm"
            label="Try again"
            onPress={() => void handleRefresh()}
            loading={manualRefreshing || endpointsQuery.isFetching}
            disabled={endpointsQuery.fetchStatus === 'paused' || refreshWaiting}
            accessibilityHint="Asks OpenRouter for this model's providers again"
          />
          {pageUrl ? (
            <InlineLink
              role="link"
              label="View this model on openrouter.ai"
              accessibilityLabel="View this model on openrouter.ai - provider list and pricing"
              accessibilityHint="Opens openrouter.ai in browser"
              onPress={openModelPage}
            />
          ) : null}
        </View>
      </Surface>
    </>
  );

  return (
    <Screen
      testID="model-detail-screen"
      onRefresh={handleRefresh}
      refreshing={manualRefreshing || modelQuery.isRefetching || endpointsQuery.isRefetching}
      refreshDisabledUntil={refreshDisabledUntil}
      refreshTitle={
        Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt) > 0
          ? formatLastUpdated(Math.max(modelQuery.dataUpdatedAt, endpointsQuery.dataUpdatedAt))
          : undefined
      }
    >
      <Stack.Screen options={{ title: safeModelName !== '' ? safeModelName : vendor }} />

      {/* ------------------------------------------------------- header -- */}
      {/*
       * The stack title above is the one place the model's name appears. The
       * hero carries the routing id instead — the string a request is built
       * from — at list weight, on the dark bordered tile: the old 48pt white
       * squircle plus a repeated 30pt name said the same thing three times
       * and blew out against the near-black ground.
       */}
      <View style={styles.header}>
        <View style={[styles.headerRow, { gap: theme.spacing.md }]}>
          {/* Both signals omitted (#0): the signalling wrapper subscribes
              at this leaf, so a focus/online flip re-renders only the logo,
              not the whole header. */}
          <VendorLogo vendor={vendor} size={36} icons={providerIcons} retryKey={iconsRetryEpoch} />
          <View style={styles.headerText}>
            {/* Keyed by the returned id, and copying only a safe identifier:
                the validated requested id when the server's string fails
                `isSafeIdentifier`, so an in-place A→B navigation can never
                announce “Copied” for B under A's write — or copy an
                unvalidated string verbatim. */}
            <CopyableText
              key={model.id}
              value={isSafeIdentifier(model.id) ? model.id : modelId}
              accessibilityLabel={`Copy model ID ${isSafeIdentifier(model.id) ? model.id : modelId}`}
            />
            {baseSlug ? (
              <View style={styles.baseSlugRow}>
                <Text variant="caption" tone="tertiary">
                  {'Base model: '}
                </Text>
                {isSafeIdentifier(baseSlug) ? (
                  <CopyableText
                    key={baseSlug}
                    value={baseSlug}
                    tone="tertiary"
                    numberOfLines={2}
                    accessibilityLabel={`Copy base model ID ${baseSlug}`}
                  />
                ) : (
                  <Text variant="caption" tone="tertiary" selectable numberOfLines={2}>
                    {baseSlug}
                  </Text>
                )}
              </View>
            ) : null}
          </View>
        </View>
        <View style={styles.chipRow}>
          {blended === 0 ? (
            hasUnconditionalPricedOverride ? (
              // No request pays the $0 base rate — an unconditional priced
              // override reprices all of them — so the Free claim is dropped
              // outright (#9, mirroring the catalog), visual and spoken alike.
              <Chip label="Base rate $0" tone="neutral" />
            ) : (
              <Chip
                label={
                  // A priced conditional override reprices matching requests
                  // above a $0 base, so the unqualified claim is false for
                  // exactly the expensive ones ("at base rate" qualifies it).
                  // Condition-aware (#9): the qualifier is only claimed when
                  // no unconditional override reprices every request.
                  `${
                    extraPrices.length > 0 || (requestPrice !== null && requestPrice > 0)
                      ? 'Free per token'
                      : 'Free'
                  }${freeAtBaseRate ? ' at base rate' : ''}`
                }
                tone="success"
              />
            )
          ) : null}
          {/*
           * 28 of 464 live models carry an `expiration_date`. A model that is
           * scheduled for removal is the one fact on this page that changes a
           * decision — nobody builds on one that is going away — and the field
           * was unreadable before (it arrived as a date string into a numeric
           * coercion), so it is shown rather than left on the floor.
           */}
          {(() => {
            const exp = model.expiration_date ? expiryState(model.expiration_date) : null;
            if (!exp) return null;
            if (exp === 'expired')
              return (
                <Chip
                  label={`Removal date ${formatCalendarDay(model.expiration_date as string)} has passed`}
                  tone="danger"
                />
              );
            return (
              <Chip
                label={`May be removed after ${formatCalendarDay(model.expiration_date as string)}`}
                tone="warning"
              />
            );
          })()}
          {createdDate(model.created) ? (
            <Text variant="caption" tone="tertiary">
              Added {formatDayLabel(createdDate(model.created) as Date)}
            </Text>
          ) : null}
          <FreshnessNote
            timestamp={modelQuery.dataUpdatedAt || null}
            suffix=" · model"
            error={
              modelQuery.data !== undefined && modelQuery.isError
                ? toApiError(modelQuery.error)
                : null
            }
          />
        </View>
      </View>

      {description ? (
        // No line cap (a four-line cap with no expansion path simply deletes
        // the rest for sighted readers), but bounded and sanitised at the
        // derivation above. Full text, selectable so it can be copied whole.
        <Text variant="callout" tone="secondary" selectable>
          {description}
        </Text>
      ) : null}

      {/* ----------------------------------------------------- pricing -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader
          title={`Pricing — per 1M tokens${isFreeVariant(model.id) && blended === 0 ? ' (free variant)' : ''}`}
        />
        <Surface level="base" padding={theme.spacing.lg}>
          {blended === 0 ? (
            // Genuinely zero-priced (every side exactly 0): one "Free" stat
            // instead of three identical $0 figures that say nothing.
            <Stat
              label="Price"
              // An unconditional priced override reprices every request, so
              // no request is free at the $0 base (#9): the Free claim drops
              // to the base-rate fact, mirroring the catalog row. A merely
              // conditional override keeps "Free … at base rate" below.
              value={hasUnconditionalPricedOverride ? 'Base rate $0' : 'Free'}
              tone={hasUnconditionalPricedOverride ? 'primary' : 'success'}
              detail={
                hasUnconditionalPricedOverride
                  ? 'Priced override applies to all requests'
                  : freeAtBaseRate
                    ? isFreeVariant(model.id)
                      ? 'No charge per token at base rate on this variant'
                      : 'No charge per token at base rate'
                    : isFreeVariant(model.id)
                      ? 'No charge per token on this variant'
                      : 'No charge per token'
              }
              tabular
            />
          ) : (
            <View style={[styles.statRow, { gap: theme.spacing.md }]}>
              <Stat
                label="Input"
                value={prompt === null ? 'Not priced' : formatPricePer1M(prompt)}
                tone={prompt === null ? 'tertiary' : 'primary'}
                tabular
                reserveDeltaSlot
                style={statCellStyle}
              />
              <Stat
                label="Output"
                value={completion === null ? 'Not priced' : formatPricePer1M(completion)}
                tone={completion === null ? 'tertiary' : 'primary'}
                tabular
                reserveDeltaSlot
                style={statCellStyle}
              />
              <Stat
                label="Blended"
                value={blended === null ? 'Not priced' : formatPricePer1M(blended)}
                tone={blended === null ? 'tertiary' : 'primary'}
                detail="1M in + 1M out"
                tabular
                style={statCellStyle}
              />
            </View>
          )}
        </Surface>
        <Text variant="caption" tone="tertiary">
          {pricingCaption}
        </Text>
        {secondaryPriceItems.length > 0 ? <FactCard items={secondaryPriceItems} /> : null}
      </Section>

      {/* ------------------------------------------------- capabilities -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Capabilities" />
        {capabilityItems.length > 0 ? <FactCard items={capabilityItems} /> : null}
        {unsetCapabilityLabels.length > 0 ? (
          <Text variant="caption" tone="tertiary">
            {`Not stated — ${unsetCapabilityLabels.join(', ')}.`}
          </Text>
        ) : null}
      </Section>

      {parameters.length > 0 || efforts.length > 0 ? (
        <Section gap={theme.spacing.sm}>
          <SectionHeader title="Supported parameters" />
          <Surface level="base" padding={theme.spacing.lg}>
            {/*
             * One accessibility stop for the whole chip set (the
             * ProviderCard chipWrap pattern): the outer view carries the
             * spoken list; the inner row — visually identical — is hidden
             * from AT so a screen reader hears the parameters once, not
             * once per chip. The `+N more` row below keeps its own stop.
             * On web the hiding is deliberately NOT applied: RNW renders a
             * generic div whose `aria-label` browsers ignore, so the
             * composed label alone would leave the list silent — web AT
             * browses the actual chips instead (native keeps one stop).
             */}
            <View
              accessible
              accessibilityLabel={`Supported parameters: ${supportedChips.slice(0, 24).join(', ')}${supportedChips.length > 24 ? `, and ${supportedChips.length - 24} more` : ''}`}
              style={styles.chipWrap}
            >
              <View
                style={styles.chipWrap}
                {...(Platform.OS !== 'web'
                  ? ({
                      accessibilityElementsHidden: true,
                      importantForAccessibility: 'no-hide-descendants' as const,
                    } as Record<string, unknown>)
                  : null)}
              >
                {supportedChips.slice(0, 24).map((parameter) => (
                  <Chip key={parameter} label={parameter} tone="neutral" />
                ))}
              </View>
            </View>
            {supportedChips.length > 24 ? (
              <View
                style={{
                  flexDirection: 'row',
                  flexWrap: 'wrap',
                  gap: Spacing.xs,
                  marginTop: Spacing.sm,
                }}
              >
                <Text variant="caption" tone="tertiary">
                  {pageUrl
                    ? `+${supportedChips.length - 24} more — see the full list on openrouter.ai. `
                    : `+${supportedChips.length - 24} more. `}
                </Text>
                {pageUrl ? (
                  <InlineLink
                    role="link"
                    label="View this model on openrouter.ai"
                    accessibilityLabel="View this model on openrouter.ai - full supported parameters"
                    accessibilityHint="Opens openrouter.ai in browser"
                    onPress={openModelPage}
                  />
                ) : null}
              </View>
            ) : null}
          </Surface>
        </Section>
      ) : null}

      {/* Benchmarks sit above Providers: decision data in the same class as
          pricing/capabilities must not wait behind the longest section on
          the screen (up to 36 provider cards). */}
      {/* -------------------------------------------------- benchmarks -- */}
      {benchmarks.length > 0 ? (
        <Section gap={theme.spacing.sm}>
          <SectionHeader title={benchmarksTitle} />
          <BenchmarkCard rows={benchmarks} largeType={largeType} />
          {benchmarkOverflow > 0 ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text variant="caption" tone="tertiary">
                {benchmarkOverflow} further result{benchmarkOverflow === 1 ? '' : 's'} not shown.
                {pageUrl ? ' The full set is on the model page at openrouter.ai.' : ''}
              </Text>
              {pageUrl ? (
                <InlineLink
                  role="link"
                  label="View this model on openrouter.ai"
                  accessibilityLabel="View this model on openrouter.ai - all benchmarks"
                  accessibilityHint="Opens openrouter.ai in browser"
                  onPress={openModelPage}
                />
              ) : null}
            </View>
          ) : null}
        </Section>
      ) : null}

      {/* ---------------------------------------------------- providers -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Providers" />
        {restoreSettled &&
        isOfflinePending(endpointsQuery.isPending, endpointsQuery.fetchStatus, online) ? (
          <ErrorState
            announceOnMount
            compact
            error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
            onRetry={() => void endpointsQuery.refetch()}
            busy={endpointsQuery.isFetching}
            paused={endpointsQuery.fetchStatus === 'paused'}
          />
        ) : endpointsQuery.isPending ? (
          <SkeletonList rows={3} />
        ) : endpointsNotFound ? (
          // A settled 404 is its own branch, ahead of the generic error:
          // the server answered with an error, not an empty list.
          renderProvidersEmptySurface(true)
        ) : endpointsQuery.isError && endpointsQuery.error && endpointsQuery.data === undefined ? (
          // First-fetch failure with nothing retained: the real error (with
          // its Retry-After handling), never "no endpoint list" — this
          // branch was dead code while the empty check ran first, because
          // no data implies an empty providers list.
          <ErrorState
            announceOnMount
            compact
            error={endpointsApiError as ApiError}
            onRetry={() => void endpointsQuery.refetch()}
            // Non-retryable kinds render no `ErrorState` button of their
            // own (#14) — carry the manual Try again here too, exactly as
            // the model first-load branch above does.
            remedyAction={
              endpointsApiError && !endpointsApiError.retryable ? (
                <Button
                  label="Try again"
                  variant="secondary"
                  onPress={() => void endpointsQuery.refetch()}
                  loading={endpointsQuery.isFetching}
                  disabled={endpointsQuery.fetchStatus === 'paused' || refreshWaiting}
                />
              ) : undefined
            }
            busy={endpointsQuery.isFetching}
            paused={endpointsQuery.fetchStatus === 'paused'}
          />
        ) : providers.length === 0 ? (
          renderProvidersEmptySurface(false)
        ) : (
          <>
            {/* The sorting/routing intro lives only here, with the list it
                describes: above the loading/error/empty branches it claimed
                a cheapest-first order over providers that do not exist on
                those states. */}
            <Text variant="caption" tone="tertiary">
              Sorted cheapest first by published list price, endpoints without a complete price
              last. OpenRouter chooses the provider when a request runs, weighted among providers in
              good standing and subject to routing settings — the provider and price reached can
              differ from this public list.
            </Text>
            {/* Always mounted (renders null while healthy) so the
                absent→present transition announces natively; the
                deadline retires its own disabled state. */}
            <PartialNotice
              failedCount={endpointsQuery.isError ? 1 : 0}
              noun="refresh"
              onRetry={() => void handleRefresh()}
              busy={endpointsQuery.isFetching}
              paused={endpointsQuery.fetchStatus === 'paused'}
              disabledUntil={refreshDisabledUntil}
            />
            {endpointsQuery.data !== undefined ? (
              // No `error` here while the PartialNotice above is showing:
              // both would say “Couldn't refresh” and announce it twice.
              // The line stays a neutral age read; an offline device still
              // surfaces through FreshnessNote's own offline branch.
              <FreshnessNote
                timestamp={endpointsQuery.dataUpdatedAt || null}
                suffix=" · providers"
              />
            ) : null}
            <View style={styles.providerList}>
              {visibleProviders.map((provider, index) => (
                <ProviderCard
                  key={provider.key}
                  provider={provider}
                  rank={index}
                  priceLabel={priceLabels[index] ?? null}
                  modelContext={model.context_length}
                  modelMaxCompletionTokens={positive(model.top_provider?.max_completion_tokens)}
                  priceColumnWidth={scaledPriceColumnWidth}
                  largeType={largeType}
                  icons={providerIcons}
                  iconsUpdatedAt={iconsRetryEpoch}
                  headRef={headRefFor(index)}
                />
              ))}
            </View>
            {hiddenProviderCount > 0 && revealedCount < 36 ? (
              <Button
                variant="ghost"
                label={`Show ${Math.min(PROVIDER_CARD_LIMIT, hiddenProviderCount)} more provider${Math.min(PROVIDER_CARD_LIMIT, hiddenProviderCount) === 1 ? '' : 's'}`}
                onPress={() => {
                  const next = Math.min(36, revealTarget + PROVIDER_CARD_LIMIT, providers.length);
                  const firstNewRank = Math.min(revealTarget, providers.length);
                  setRevealTarget(next);
                  // Focus for the first new head is deferred to the effect
                  // above: iOS moves it the moment the card mounts; the
                  // rest announce (and web DOM-focuses) once the reveal
                  // settles — safely before the 36-cap swaps this button
                  // for the external link.
                  pendingFocusRankRef.current = { rank: firstNewRank, modelId };
                }}
                accessibilityHint="Shows the next providers by price"
              />
            ) : hiddenProviderCount > 0 && pageUrl ? (
              <InlineLink
                role="link"
                label="Show all providers on openrouter.ai"
                accessibilityHint="Opens openrouter.ai in browser"
                onPress={openModelPage}
              />
            ) : providers.length > PROVIDER_CARD_LIMIT ? (
              <Button
                variant="ghost"
                label="Show fewer providers"
                onPress={() => {
                  setRevealTarget(PROVIDER_CARD_LIMIT);
                  setRevealedCount(PROVIDER_CARD_LIMIT);
                  if (Platform.OS === 'ios')
                    pendingFocusRankRef.current = { rank: PROVIDER_CARD_LIMIT - 1, modelId };
                  else announce(`Showing ${PROVIDER_CARD_LIMIT} of ${providers.length} providers`);
                }}
                accessibilityHint="Collapses back to the first providers by price"
              />
            ) : null}
          </>
        )}
      </Section>
    </Screen>
  );
}

/* ------------------------------------------------------------ fragments -- */

/** How long the transient `Copied` swap stays up after a press-to-copy. */
const COPIED_FEEDBACK_MS = 2000;

/**
 * A mono identifier a request is built from (the model id here, the provider
 * routing tag on its card), press-to-copy: the string a user must paste is
 * never something they have to retype from a truncated label. The write is
 * fire-and-forget with the house selection haptic and a transient `Copied`
 * swap; there is deliberately NO auto-clear — unlike a secret key these are
 * public identifiers, and clearing the user's clipboard under them would be
 * a small betrayal for no gain.
 */
const CopyableText = React.memo(function CopyableText({
  value,
  numberOfLines = undefined,
  tone = 'primary',
  accessibilityLabel,
}: {
  value: string;
  numberOfLines?: number;
  tone?: TextTone;
  accessibilityLabel: string;
}) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Completion guards: a write resolving after unmount, after `value`
  // changed under a persisting instance, or after a newer press must not
  // announce, haptic, or swap text for a copy that is no longer this one.
  const mountedRef = useRef(true);
  const valueRef = useRef(value);
  const copyGenerationRef = useRef(0);
  // Every caller keys this component by its value (model id, base slug,
  // provider tag), so a value change remounts it and resets `copied` —
  // the one mechanism, pinned by the keyed-remount test. This effect only
  // keeps `valueRef` in sync for `stillCurrent` below; there is
  // deliberately no value-change branch here, because under a persisting
  // instance it could never fire (and a test could not fail without it).
  useEffect(() => {
    mountedRef.current = true;
    valueRef.current = value;
  }, [value]);
  useEffect(
    () => () => {
      mountedRef.current = false;
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const copy = () => {
    const captured = value;
    const generation = ++copyGenerationRef.current;
    const stillCurrent = () =>
      mountedRef.current &&
      valueRef.current === captured &&
      copyGenerationRef.current === generation;
    void Clipboard.setStringAsync(captured)
      .then((written) => {
        if (!stillCurrent()) return;
        if (written === false) throw new Error('the clipboard refused the write');
        announce('Copied to clipboard');
        void haptics.selection();
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          // Clear whenever this copy generation is still the latest; gating
          // on the (possibly changed) value left the swap stuck on.
          if (mountedRef.current && copyGenerationRef.current === generation) {
            setCopied(false);
          }
        }, COPIED_FEEDBACK_MS);
      })
      .catch(() => {
        if (!stillCurrent()) return;
        announce('Copy failed — the clipboard refused the copy');
        setCopied(false);
      });
  };

  return (
    <Pressable
      onPress={copy}
      accessibilityRole="button"
      accessibilityLabel={copied ? `${accessibilityLabel}. Copied` : accessibilityLabel}
      accessibilityHint="Copies this identifier"
      // The house 44pt pattern (FreshnessNote/InlineLink): the box is
      // reserved only on web, where hitSlop cannot grow the DOM hit area;
      // on native the slop reaches 44 without inflating the header row or
      // every tagged provider card by a full 44pt box.
      hitSlop={Platform.OS === 'web' ? 0 : { top: 13, bottom: 13 }}
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        styles.copyable,
        { gap: theme.spacing.xs, borderRadius: theme.radius.sm },
        Platform.OS === 'web' ? { minHeight: 44, justifyContent: 'center' as const } : null,
        pressed || hovered
          ? { backgroundColor: theme.colors.surfacePressed, borderRadius: theme.radius.sm }
          : null,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
              borderRadius: theme.radius.sm,
            }
          : null,
      ]}
    >
      <Text variant="mono" tone={tone} numberOfLines={numberOfLines} style={styles.copyableText}>
        {copied ? 'Copied' : value}
      </Text>
      {/* Static-SVG copy mark via the canonical `Icon` dispatch, not a
          per-instance `SymbolView`: up to 36 retained copies on this screen
          would each pay the Android font-load cycle inside every
          reveal-step commit. */}
      <Icon name="copy" size={14} tone="tertiary" />
    </Pressable>
  );
});

/**
 * Benchmark rows (see `benchmarkRows` for the ordering). Only the 0..100
 * Artificial Analysis rows get the visual scale claim — the mini-bar
 * normalised to 0..100, the `/100` suffix, "out of 100" for a screen
 * reader. Every other row renders as a plain label/value pair with its own
 * scale unstated, exactly as the pre-bar FactCard did: a Design Arena ELO
 * is `1,150`, not `1.15K/100` under a full bar.
 */
const BenchmarkCard = React.memo(function BenchmarkCard({
  rows,
  largeType = false,
}: {
  rows: readonly BenchmarkRowData[];
  /** Lift the 2-line label cap at large type so the card grows instead. */
  largeType?: boolean;
}) {
  const theme = useTheme();
  return (
    <Surface level="base" padding={0}>
      {rows.map((row, index) => {
        const rowStyle = [
          {
            paddingVertical: theme.spacing.md,
            paddingHorizontal: theme.spacing.lg,
          },
          index > 0
            ? { borderTopWidth: theme.hairline, borderColor: theme.colors.separator }
            : null,
        ];

        if (row.scale === 'other') {
          const displayValue = formatOtherBenchmarkValue(row.value);
          return (
            <View
              key={`${row.label}-${index}`}
              style={[styles.factRow, ...rowStyle]}
              accessible
              accessibilityLabel={`${row.label}: ${displayValue}`}
            >
              <Text variant="callout" tone="secondary" style={styles.factLabel}>
                {row.label}
              </Text>
              <Text variant="callout" tabular style={styles.factValue}>
                {displayValue}
              </Text>
            </View>
          );
        }

        const widthPercent = Math.min(100, Math.max(0, row.value));
        return (
          <View
            key={`${row.label}-${index}`}
            style={[styles.benchmarkRow, { gap: theme.spacing.md }, ...rowStyle]}
            accessible
            accessibilityLabel={`${row.label}: ${formatIndex(row.value)} out of 100`}
          >
            <Text
              variant="callout"
              tone="secondary"
              numberOfLines={largeType ? undefined : 2}
              style={styles.benchmarkLabel}
            >
              {row.label}
            </Text>
            <View
              style={[
                styles.benchmarkTrack,
                { borderRadius: theme.radius.pill, backgroundColor: theme.colors.track },
              ]}
            >
              <View
                style={[
                  styles.benchmarkFill,
                  {
                    width: `${widthPercent}%`,
                    borderRadius: theme.radius.pill,
                    backgroundColor: theme.colors.accent,
                  },
                ]}
              />
            </View>
            <Text variant="callout" tabular style={styles.benchmarkValue}>
              {`${formatIndex(row.value)}/100`}
            </Text>
          </View>
        );
      })}
    </Surface>
  );
});

/** A card of label/value rows, separated by hairlines rather than boxed twice. */
const FactCard = React.memo(function FactCard({
  items,
}: {
  items: readonly { label: string; value: string; tone?: TextTone }[];
}) {
  const theme = useTheme();
  return (
    <Surface level="base" padding={0}>
      {items.map((item, index) => (
        <View
          key={`${item.label}-${index}`}
          style={[
            styles.factRow,
            { paddingVertical: theme.spacing.md, paddingHorizontal: theme.spacing.lg },
            index > 0
              ? {
                  borderTopWidth: theme.hairline,
                  borderColor: theme.colors.separator,
                }
              : null,
          ]}
          accessible
          accessibilityLabel={`${item.label}: ${item.value}`}
        >
          <Text variant="callout" tone="secondary" style={styles.factLabel}>
            {item.label}
          </Text>
          <Text variant="callout" tone={item.tone ?? 'primary'} tabular style={styles.factValue}>
            {item.value}
          </Text>
        </View>
      ))}
    </Surface>
  );
});

const ProviderCard = React.memo(function ProviderCard({
  provider,
  rank,
  priceLabel,
  modelContext,
  modelMaxCompletionTokens,
  priceColumnWidth,
  largeType = false,
  icons,
  iconsUpdatedAt,
  headRef,
}: {
  provider: ProviderRow;
  rank: number;
  /** `Cheapest` / `Joint cheapest` for the lowest blended price, else `null`. */
  priceLabel: string | null;
  modelContext: number | null;
  /**
   * The model's own advertised max output (`top_provider`), or `null` when
   * unknown. An endpoint reporting this same figure is not "limited" to
   * anything — the claim below fires only below it.
   */
  modelMaxCompletionTokens: number | null;
  /**
   * The scaled, capped price-column width, computed at the root so a
   * Dynamic Type change reaches memoized cards as a prop change instead of
   * being swallowed by the memo bail.
   */
  priceColumnWidth: number;
  /**
   * Large-type uncapping: lift the name/meta 2-line caps so the card grows
   * (the price column stays capped, its figures wrap) instead of
   * ellipsising the routing-decision data at 1.3x+/AX sizes.
   */
  largeType?: boolean;
  icons: ProviderIconMap;
  /** Icons-read success stamp, forwarded as the logo's `retryKey`. */
  iconsUpdatedAt: number;
  headRef?: React.Ref<View>;
}) {
  const theme = useTheme();

  // Routed through `src/lib/format`, not `.toFixed(0)` — a positive rate must
  // never round to a false "0 tok/s", and the house rule is that no number is
  // formatted outside this module.
  // Latency/throughput carry one trailing window for both figures: they
  // are `*_last_30m` samples, and uptime on this same card is explicitly
  // windowed — presenting them timelessly read as current/typical.
  const meta = [
    provider.latency !== null ? formatDuration(provider.latency) : null,
    provider.throughput !== null ? formatRate(provider.throughput, 'tok/s') : null,
    provider.latency !== null || provider.throughput !== null ? 'last 30 min' : null,
    provider.quantization,
  ].filter((part): part is string => part !== null);

  // An endpoint that accepts fewer tokens than the model advertises is a real
  // reason to route elsewhere, so it is called out rather than buried.
  const truncated =
    provider.contextLength !== null &&
    modelContext !== null &&
    modelContext > 0 &&
    provider.contextLength < modelContext;

  // Same discipline for output: "Limited to…" only when the endpoint's max
  // sits below the model's own advertised maximum. When they coincide the
  // chip contradicted the Capabilities card's unqualified figure on the
  // same screen; when the model figure is unknown the endpoint's cap is
  // stated neutrally instead of as a restriction.
  const outputLimited =
    provider.maxCompletionTokens !== null &&
    modelMaxCompletionTokens !== null &&
    provider.maxCompletionTokens < modelMaxCompletionTokens;
  const outputNeutral = provider.maxCompletionTokens !== null && modelMaxCompletionTokens === null;
  const hasAnyChip =
    priceLabel !== null ||
    truncated ||
    outputLimited ||
    outputNeutral ||
    provider.implicitCaching ||
    provider.toolChoice === true ||
    provider.overrideLabel !== null ||
    provider.hasOverride ||
    provider.status !== null;

  return (
    <Surface level="base" padding={0} bordered>
      {/*
       * The merged spoken summary wraps only the non-interactive head row.
       * The copy-tag Pressable below sits OUTSIDE that accessible view as
       * its own sibling stop: an `accessible` ancestor collapses its whole
       * subtree into one element (notably on iOS, where
       * `accessibilityElementsHidden={false}` on the child does not win),
       * so nesting the button inside the summary made "Copy provider tag"
       * unreachable by VoiceOver/TalkBack even though sighted taps worked.
       */}
      <View style={[styles.provider, { padding: theme.spacing.lg, gap: theme.spacing.sm }]}>
        <View
          ref={headRef}
          // Web reveal-focus target: a bare `tabIndex: -1` div is a generic
          // element whose `aria-label` browsers ignore, so DOM focus after
          // the 36-cap swap landed on a nameless element. `role="group"`
          // (forwarded by RNW's View to the div — verified in its
          // `forwardedProps`) makes the composed summary label a name
          // browsers honour; RN's own `accessibilityRole` has no `group`
          // value, hence the web-only DOM spread rather than a native prop.
          {...(Platform.OS === 'web'
            ? ({ tabIndex: -1, role: 'group' } as Record<string, unknown>)
            : null)}
          accessible
          accessibilityLabel={[
            // The routing slug is the actionable fact — it is what goes in the
            // request — and it is the only thing distinguishing four endpoints
            // that all display as "Google".
            provider.tag
              ? `${rank + 1}. ${provider.name}, route ${provider.tag}`
              : `${rank + 1}. ${provider.name}`,
            priceLabel ? priceLabel.toLowerCase() : null,
            provider.blended === null
              ? provider.input === null && provider.output === null
                ? 'price not published'
                : 'combined price not published'
              : `${formatPricePer1M(provider.blended)} for 1M input and 1M output tokens`,
            // The unit rides every incomplete fragment: without it a
            // half-priced card's "$0.06" is ambiguous by 1e6 (per token
            // or per 1M?) to a screen-reader user with no caption to read.
            provider.input === null
              ? null
              : provider.blended === null
                ? `input ${formatPricePer1M(provider.input)} per 1M tokens`
                : `input ${formatPricePer1M(provider.input)}`,
            provider.output === null
              ? null
              : provider.blended === null
                ? `output ${formatPricePer1M(provider.output)} per 1M tokens`
                : `output ${formatPricePer1M(provider.output)}`,
            provider.latency === null
              ? null
              : `latency ${formatDuration(provider.latency)} over the last 30 minutes`,
            provider.throughput === null
              ? null
              : `throughput ${formatRate(provider.throughput, 'tok/s')} over the last 30 minutes`,
            provider.quantization,
            // The chip facts the sighted card shows, spoken here so the head
            // stop carries the whole routing decision — status, output
            // limit, caching, tool choice and any conditional-rate override
            // — instead of stranding them as loose stops after Copy tag.
            provider.status ? sentenceCaseStatus(provider.status) : null,
            outputLimited && provider.maxCompletionTokens !== null
              ? `limited to ${formatTokens(provider.maxCompletionTokens)} output tokens`
              : outputNeutral && provider.maxCompletionTokens !== null
                ? `max output ${formatTokens(provider.maxCompletionTokens)} tokens`
                : null,
            provider.implicitCaching ? 'implicit caching' : null,
            provider.toolChoice === true ? 'tool choice' : null,
            provider.overrideLabel ?? (provider.hasOverride ? 'conditional pricing' : null),
            provider.uptime === null
              ? 'uptime not reported'
              : `uptime ${formatPercentValue(provider.uptime * 100)} over ${provider.uptimeWindow === '30m' ? 'the last 30 minutes' : 'the last day'}`,
            truncated && provider.contextLength !== null
              ? `context limited to ${formatTokens(provider.contextLength)} tokens`
              : null,
          ]
            .filter(Boolean)
            .join(', ')}
        >
          <View style={styles.providerHead}>
            <View style={styles.providerLogo}>
              {/* Both signals omitted (#0): the signalling wrapper
                  subscribes at this leaf, so a flip re-renders only logos,
                  never every memoized ProviderCard above them. */}
              <VendorLogo
                vendor={provider.name}
                kind="provider"
                size={32}
                icons={icons}
                retryKey={iconsUpdatedAt}
                transitionMs={0}
              />
            </View>
            <View style={styles.providerTitle}>
              <Text variant="bodyStrong" numberOfLines={largeType ? undefined : 2}>
                {provider.name}
              </Text>
              {meta.length > 0 ? (
                <Text variant="caption" tone="tertiary" numberOfLines={largeType ? undefined : 2}>
                  {meta.join(' · ')}
                </Text>
              ) : null}
            </View>
            <View style={[styles.providerPrice, { width: priceColumnWidth }]}>
              <Text variant="callout" tabular>
                {provider.blended !== null
                  ? formatPricePer1M(provider.blended)
                  : provider.input === null && provider.output === null
                    ? 'Not priced'
                    : 'Incomplete price'}
              </Text>
              {provider.blended !== null ? (
                <Text
                  variant="micro"
                  tone="tertiary"
                  numberOfLines={1}
                  style={styles.providerPriceCaption}
                >
                  / 1M blended
                </Text>
              ) : provider.input !== null || provider.output !== null ? (
                <Text
                  variant="micro"
                  tone="tertiary"
                  numberOfLines={1}
                  style={styles.providerPriceCaption}
                >
                  per 1M tokens
                </Text>
              ) : null}
              {provider.input !== null || provider.output !== null ? (
                <>
                  <Text
                    variant="caption"
                    tone="secondary"
                    tabular
                    style={styles.providerPriceCaption}
                  >
                    {provider.input === null
                      ? 'In not published'
                      : `In ${formatPricePer1M(provider.input)}`}
                  </Text>
                  <Text
                    variant="caption"
                    tone="secondary"
                    tabular
                    style={styles.providerPriceCaption}
                  >
                    {provider.output === null
                      ? 'Out not published'
                      : `Out ${formatPricePer1M(provider.output)}`}
                  </Text>
                </>
              ) : null}
              <Text
                variant="micro"
                tone={
                  provider.uptime === null
                    ? 'tertiary'
                    : provider.uptime >= 0.99
                      ? 'primary'
                      : provider.uptime >= 0.9
                        ? 'secondary'
                        : 'danger'
                }
                tabular
              >
                {provider.uptime === null
                  ? 'uptime not reported'
                  : `${formatPercentValue(provider.uptime * 100)} up · ${provider.uptimeWindow === '30m' ? 'last 30 min' : 'last day'}`}
              </Text>
            </View>
          </View>
        </View>

        {provider.tag ? (
          // Sibling of the accessible summary above, never inside it (see
          // the note at the card root), on its own line indented to sit
          // under the provider name: the tag is the one field that must
          // always be readable — and copyable, since it is what goes in a
          // request. Not folded into `meta`, which is mostly
          // latency/quantization.
          <View style={{ marginStart: 32 + theme.spacing.md }}>
            <CopyableText
              value={provider.tag}
              tone="tertiary"
              accessibilityLabel={`Copy provider tag ${provider.tag}`}
            />
          </View>
        ) : null}

        {/*
         * One neutral treatment for every tag on the card, sentence case
         * throughout. Green is reserved for the two states it means
         * something on — the cheapest price and a live endpoint — so the
         * row never mixes four colours in one line again.
         *
         * Native: visual only — every fact is already in the spoken head
         * summary above, so AT stops at the head and Copy tag. On web the
         * hiding is NOT applied: web AT browses the chips as their own
         * stops (the head's `role="group"` label is honoured there, but
         * collapsing the chips into it is the native summary's job).
         */}
        {/* Mounted only when a chip is actually earned: the card body is a
            flex column with a gap, so an always-mounted empty wrap left a
            phantom 8dp after the last real line on chipless cards. */}
        {hasAnyChip ? (
          <View
            style={styles.chipWrap}
            {...(Platform.OS !== 'web'
              ? ({
                  accessibilityElementsHidden: true,
                  importantForAccessibility: 'no-hide-descendants' as const,
                } as Record<string, unknown>)
              : null)}
          >
            {priceLabel ? <Chip label={priceLabel} tone="success" /> : null}
            {truncated && provider.contextLength !== null ? (
              <Chip
                label={`Limited to ${formatTokens(provider.contextLength)} context`}
                tone="warning"
              />
            ) : null}
            {outputLimited && provider.maxCompletionTokens !== null ? (
              <Chip
                label={`Limited to ${formatTokens(provider.maxCompletionTokens)} output`}
                tone="neutral"
              />
            ) : outputNeutral && provider.maxCompletionTokens !== null ? (
              <Chip
                label={`Max output ${formatTokens(provider.maxCompletionTokens)}`}
                tone="neutral"
              />
            ) : null}
            {provider.implicitCaching ? <Chip label="Implicit caching" tone="neutral" /> : null}
            {provider.toolChoice === true ? <Chip label="Tool choice" tone="neutral" /> : null}
            {provider.overrideLabel ? (
              <Chip
                label={provider.overrideLabel}
                tone={provider.overrideLabel.startsWith('Higher') ? 'warning' : 'neutral'}
              />
            ) : provider.hasOverride ? (
              <Chip label="Conditional pricing" tone="neutral" />
            ) : null}
            {provider.status ? (
              <Chip
                label={sentenceCaseStatus(provider.status)}
                tone={providerStatusTone(provider.status)}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    </Surface>
  );
});

const styles = StyleSheet.create({
  block: { paddingBottom: Spacing.sm },
  header: { gap: Spacing.md },
  headerRow: { flexDirection: 'row', alignItems: 'flex-start' },
  headerText: { flex: 1, minWidth: 0, gap: Spacing.xxs },
  copyable: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
  },
  copyableText: { flexShrink: 1 },
  baseSlugRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  providerSurfaceActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.md,
    marginTop: Spacing.md,
  },
  chipRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.sm },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.xs + Spacing.xxs },
  statRow: { flexDirection: 'row', flexWrap: 'wrap' },
  statCell: { flexGrow: 1, flexBasis: 88, minWidth: 0 },
  factRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: Spacing.lg,
  },
  factLabel: { flexShrink: 1 },
  factValue: { textAlign: 'right', flexShrink: 0, maxWidth: '55%' },
  paragraphTop: { marginTop: Spacing.xs + Spacing.xxs },
  benchmarkRow: { flexDirection: 'row', alignItems: 'center' },
  benchmarkLabel: { flex: 1.4, flexShrink: 1 },
  benchmarkTrack: { flex: 1, height: 6, overflow: 'hidden' },
  benchmarkFill: { height: '100%' },
  benchmarkValue: { flex: 0.8, textAlign: 'right' },
  providerList: { gap: Spacing.sm },
  provider: {},
  providerHead: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.md },
  // Optical offset: the tile aligns to the provider name's first line (the
  // header pattern), not the centre of a 3-4 line head block.
  providerLogo: { marginTop: Spacing.xxs },
  providerTitle: { flex: 1, minWidth: 0, gap: Spacing.xxs },
  providerPrice: { alignItems: 'flex-end', flexShrink: 0, gap: Spacing.xxs },
  providerPriceCaption: { textAlign: 'right' },
});
