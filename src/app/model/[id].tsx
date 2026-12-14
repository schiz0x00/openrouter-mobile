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
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  PixelRatio,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { isFreeVariant, pricePerMillion, vendorOf } from '../(tabs)/models';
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
import { VendorLogo } from '../../components/VendorLogo';
import {
  queryKeys,
  settleOrPaused,
  useModel,
  useModelEndpoints,
  useProviderIcons,
} from '../../hooks/queries';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ApiError, toApiError } from '../../lib/api/errors';
import { modelPageUrl } from '../../lib/api/capabilities';
import { isSafeIdentifier } from '../../lib/api/openrouter';
import { Icon } from '../../components/ui/Icon';
import { openExternalOrSay } from '../../lib/external';
import { useIsOnline, useTabFocused } from '../../hooks/useTabWarm';
import type { ModelEndpoint, Model, ModelPricingOverride } from '../../lib/api/schemas';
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

function humanizeKey(key: string): string {
  return key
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

  for (const [group, groupValue] of Object.entries(benchmarks)) {
    const groupLabel = Object.hasOwn(BENCHMARK_LABELS, group)
      ? (BENCHMARK_LABELS[group] as string)
      : humanizeKey(group);
    const isArtificialAnalysis = group === 'artificial_analysis';
    const scale: BenchmarkScale = isArtificialAnalysis ? 'percent100' : 'other';

    if (typeof groupValue === 'number') {
      if (
        Number.isFinite(groupValue) &&
        !(scale === 'percent100' && (groupValue < 0 || groupValue > 100))
      )
        rows.push({ label: groupLabel, value: groupValue, groupLabel, scale });
      continue;
    }
    if (Array.isArray(groupValue)) {
      for (const entry of groupValue) {
        if (typeof entry !== 'object' || entry === null) continue;
        const rec = entry as Record<string, unknown>;
        const eloRaw = rec.elo ?? rec.value ?? rec.score;
        const n = parseBenchmarkNumber(eloRaw);
        if (n === null) continue;
        const arena =
          typeof rec.arena === 'string'
            ? rec.arena
            : typeof rec.category === 'string'
              ? rec.category
              : null;
        // An Artificial Analysis array entry is a 0..100 index in the same
        // scale as its object-shaped siblings — never an ELO. It takes the
        // group's percent100 scale (and its 0..100 drop, and its
        // strongest-first ordering) with its own name as the label; only
        // non-AA array groups are ELOs on their own scale.
        if (scale === 'percent100' && (n < 0 || n > 100)) continue;
        const nameKey =
          typeof rec.name === 'string' && rec.name.trim() !== ''
            ? rec.name
            : typeof rec.metric === 'string' && rec.metric.trim() !== ''
              ? rec.metric
              : null;
        const entryName = nameKey
          ? Object.hasOwn(BENCHMARK_LABELS, nameKey)
            ? (BENCHMARK_LABELS[nameKey] as string)
            : humanizeKey(nameKey)
          : arena;
        rows.push({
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

    for (const [metric, raw] of Object.entries(groupValue as Record<string, unknown>)) {
      const n = parseBenchmarkNumber(raw);
      if (n === null) continue;
      if (scale === 'percent100' && (n < 0 || n > 100)) continue;
      const metricLabel = Object.hasOwn(BENCHMARK_LABELS, metric)
        ? (BENCHMARK_LABELS[metric] as string)
        : humanizeKey(metric);
      rows.push({
        label: isArtificialAnalysis ? metricLabel : `${groupLabel} · ${metricLabel}`,
        value: n,
        groupLabel,
        scale,
      });
    }
  }

  const percentRows = rows
    .filter((row) => row.scale === 'percent100')
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  // `filter` preserves creation order, so the other-scale rows stay grouped
  // exactly as the server sent them — never raw-sorted against a percentage.
  const otherRows = rows.filter((row) => row.scale === 'other');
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
  for (const o of overrides) {
    const effIn = safePricePerMillion(o.prompt) ?? baseIn;
    const effOut = safePricePerMillion(o.completion) ?? baseOut;
    if (safePricePerMillion(o.prompt) === null && safePricePerMillion(o.completion) === null)
      continue;
    const eff = effIn + effOut;
    if (!Number.isFinite(eff)) continue;
    directions.add(Math.abs(eff - base) <= 1e-9 ? 'same' : eff > base ? 'higher' : 'lower');
    if (conditionLabel === null) {
      const described = describeOverride(o);
      if (described) {
        conditionLabel =
          o.min_prompt_tokens !== null &&
          o.min_prompt_tokens > 0 &&
          (o.utc_start === null || o.utc_start === undefined) &&
          (o.utc_end === null || o.utc_end === undefined) &&
          !(Array.isArray(o.utc_days) && o.utc_days.length > 0)
            ? `above ${formatTokens(o.min_prompt_tokens)} tokens`
            : 'at certain times';
      }
    }
  }
  if (directions.size === 0) return null;
  if (directions.size > 1)
    return conditionLabel
      ? `Different rate ${conditionLabel}`
      : 'Different rate (conditional pricing)';
  const only = [...directions][0];
  const dirWord = only === 'higher' ? 'Higher' : only === 'lower' ? 'Lower' : 'Same';
  return conditionLabel
    ? `${dirWord} rate ${conditionLabel}`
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
function byPrice(a: ProviderRow, b: ProviderRow): number {
  const left = a.blended ?? Number.POSITIVE_INFINITY;
  const right = b.blended ?? Number.POSITIVE_INFINITY;
  // Tiebreak on the routing slug, not the display name: four endpoints can
  // share a name *and* a price, and comparing names returns 0 for all of them,
  // leaving the rows in whatever order the server happened to send.
  if (left === right) return a.key.localeCompare(b.key);
  return left < right ? -1 : 1;
}

/** Provider cards mount expanded only up to this many by blended price. */
const PROVIDER_CARD_LIMIT = 12;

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
  if (rows[index]?.blended !== lowest) return null;
  const tied = rows.filter((row) => row.blended === lowest).length;
  return tied > 1 ? 'Joint cheapest' : 'Cheapest';
}

/* --------------------------------------------------------------- screen -- */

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
  const focused = useTabFocused();
  // Offline-safe pull-to-refresh (the house latch): TanStack pauses an
  // offline refetch (`isFetching` false, promise unsettled until reconnect),
  // so `isRefetching` alone reads false and the gesture dismisses instantly
  // with no feedback. The latch stays up until `settleOrPaused` reports the
  // refetches settled *or paused*; the provider-icons query is invalidated
  // alongside (#16) so a transient icons failure is re-asked on pull.
  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);
  const handleRefresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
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
  }, [queryClient, modelQuery, endpointsQuery]);
  const model = modelQuery.data;
  // One icons-map build hoisted here and handed to every logo on the screen,
  // rather than each ProviderCard subscribing to the query itself. Gated on
  // the model record having arrived, mirroring the Models tab's warm gate:
  // at a cold mount nothing above the fold needs the live map (the header
  // logo resolves through the static author table with the empty map), and
  // firing the all-providers read in parallel with the model+endpoints
  // reads during the push transition was a third request on a slow radio
  // for a below-the-fold decoration.
  const providerIcons = useProviderIcons(modelQuery.data !== undefined);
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

  // Reveal focus (house idiom, keys/connect): iOS moves accessibility
  // focus to the first newly revealed card head as soon as that rank mounts
  // (or, on collapse, the last card left standing). Other platforms move
  // focus to the same head once the reveal settles at its target — the
  // deferred focus is what keeps the 36-cap Button→link swap from
  // unmounting the focused button out from under the reader. A rank the
  // settled list never reaches is cleared rather than left armed to fire
  // on some later, unrelated length change.
  // The pending rank is stamped with the model it was set for: a rank set
  // under model A must never fire on model B's list after an in-place
  // navigation, so the effect drops (and clears) a foreign stamp.
  const pendingFocusRankRef = useRef<{ rank: number; modelId: string } | null>(null);
  const providerHeadRefs = useRef(new Map<number, View | null>());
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
      const node = providerHeadRefs.current.get(rank);
      if (node) {
        pendingFocusRankRef.current = null;
        const handle = findNodeHandle(node);
        if (handle != null) AccessibilityInfo.setAccessibilityFocus(handle as never);
        return;
      }
    }
    if (settled) pendingFocusRankRef.current = null;
  }, [visibleProviders.length, revealedCount, revealTarget, modelId]);

  const benchmarkData = useMemo(() => benchmarkRows(model?.benchmarks), [model?.benchmarks]);
  const benchmarks = benchmarkData.slice(0, BENCHMARK_LIMIT);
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

  if (!model && isOfflinePending(modelQuery.isPending, modelQuery.fetchStatus, online)) {
    return (
      <Screen testID="model-detail-screen">
        <Stack.Screen options={{ title: vendorOf(modelId) || modelId }} />
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={() => void modelQuery.refetch()}
          busy={modelQuery.isFetching || modelQuery.fetchStatus === 'paused'}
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
      <Screen testID="model-detail-screen">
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
    const modelErr = modelQuery.error ? toApiError(modelQuery.error) : null;
    return (
      <Screen testID="model-detail-screen">
        <Stack.Screen options={{ title: vendorOf(modelId) || modelId }} />
        {modelErr && modelErr.kind === 'not_found' ? (
          <EmptyState
            title="This model is not in the catalog"
            body={`OpenRouter has no public entry for “${modelId}”. The id may have changed, or the variant may have been retired.`}
          />
        ) : modelQuery.error ? (
          <ErrorState
            error={modelErr as ApiError}
            onRetry={() => void modelQuery.refetch()}
            busy={modelQuery.isFetching || modelQuery.fetchStatus === 'paused'}
          />
        ) : (
          <EmptyState
            title="This model is not in the catalog"
            body={`OpenRouter has no public entry for “${modelId}”. The id may have changed, or the variant may have been retired.`}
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
      <Screen testID="model-detail-screen">
        <Stack.Screen options={{ title: vendorOf(modelId) || modelId }} />
        <EmptyState
          title="This model is not in the catalog"
          body={`OpenRouter has no public entry for “${modelId}”. The id may have changed, or the variant may have been retired.`}
        />
      </Screen>
    );
  }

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
  // Only an entry with no priced side is dropped.
  const overrides = (Array.isArray(model.pricing?.overrides) ? model.pricing.overrides : []).filter(
    (o) => safePricePerMillion(o.prompt) !== null || safePricePerMillion(o.completion) !== null
  );
  const overrideRows = overrides.flatMap((o) => {
    const label = describeOverride(o) ?? 'All requests';
    const inPrice = safePricePerMillion(o.prompt);
    const outPrice = safePricePerMillion(o.completion);
    if (inPrice === null && outPrice === null) return [];
    return [
      {
        label,
        // A missing side inherits the base rate (per OpenRouter's override
        // semantics) — say so, rather than dropping it or rendering $0.00.
        value: [
          inPrice === null ? 'in at base rate' : `in ${formatPricePer1M(inPrice)}`,
          outPrice === null ? 'out at base rate' : `out ${formatPricePer1M(outPrice)}`,
        ].join(' · '),
      },
    ];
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
  const lowestThresholdIsUnconditional =
    lowestThreshold !== null &&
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
  // Large-type scaling for the stat cells (the `Segmented` /
  // `priceColumnWidthForFontScale` precedent): the flat 88dp `flexBasis`
  // does not scale, so title2 values (`Not priced`, `$15.00`) overflow it
  // at 1.3x–2x Dynamic Type — the basis grows with the font scale instead.
  const fontScale = PixelRatio.getFontScale();
  const statCellStyle = [
    styles.statCell,
    fontScale >= 1.3 ? { flexBasis: Math.ceil(88 * fontScale) } : null,
  ];

  // One caption string, assembled here so the conditional sentences cannot
  // drift apart in JSX: the threshold sentence only when a token-threshold
  // override makes it true, and the web-search sentence only for the models
  // that actually carry a web_search price (most do not).
  const hasThresholdPrice = thresholdOverrides.some(
    (o) => safePricePerMillion(o.prompt) !== null || safePricePerMillion(o.completion) !== null
  );
  // Direction is only asserted after comparing the effective override price
  // (missing side inherits base) with the base blended price — a cheaper
  // threshold override must not be captioned "a higher rate applies".
  const thresholdDirection: 'higher' | 'lower' | 'same' | 'different' | null =
    ((): typeof thresholdDirection => {
      if (lowestThreshold === null || prompt === null || completion === null) return null;
      const base = prompt + completion;
      const dirs = new Set<string>();
      for (const o of thresholdOverrides) {
        if (o.min_prompt_tokens !== lowestThreshold) continue;
        const pIn = safePricePerMillion(o.prompt);
        const pOut = safePricePerMillion(o.completion);
        if (pIn === null && pOut === null) continue;
        const eff = (pIn ?? prompt) + (pOut ?? completion);
        dirs.add(Math.abs(eff - base) <= 1e-9 ? 'same' : eff > base ? 'higher' : 'lower');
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
  const pricingCaption = `${
    lowestThreshold !== null && hasThresholdPrice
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
    ...(model.architecture?.tokenizer
      ? [{ label: 'Tokenizer', value: model.architecture.tokenizer }]
      : []),
    ...(model.architecture?.instruct_type
      ? [{ label: 'Instruct type', value: model.architecture.instruct_type }]
      : []),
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
    ...(model.reasoning?.default_effort
      ? [{ label: 'Default effort', value: model.reasoning.default_effort }]
      : []),
  ];

  const description =
    typeof model.description === 'string' && model.description.trim() !== ''
      ? model.description.trim()
      : null;
  // AA rows shed their prefix, so when every row is AA the header carries the
  // name instead; a mixed set keeps the plain heading and per-row attribution.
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
    if (pageUrl) void openExternalOrSay(pageUrl, announce, 'openrouter.ai');
  };
  // A settled endpoints 404 (see the providers section): the server
  // answered with an error, not an empty list, whatever data an earlier
  // fetch retained.
  const endpointsNotFound =
    endpointsQuery.isError &&
    !endpointsQuery.isPending &&
    !!endpointsQuery.error &&
    toApiError(endpointsQuery.error).kind === 'not_found';

  return (
    <Screen
      testID="model-detail-screen"
      onRefresh={handleRefresh}
      refreshing={manualRefreshing || modelQuery.isRefetching || endpointsQuery.isRefetching}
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
          <VendorLogo
            vendor={vendor}
            size={36}
            icons={providerIcons}
            focused={focused}
            online={online}
          />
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
            <Text variant="caption" tone="tertiary" numberOfLines={2}>
              {vendor}
            </Text>
            {baseSlug ? (
              <View style={styles.baseSlugRow}>
                <Text variant="caption" tone="tertiary">
                  {'Base model: '}
                </Text>
                {isSafeIdentifier(baseSlug) ? (
                  <CopyableText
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
            <Chip
              label={
                extraPrices.length > 0 || (requestPrice !== null && requestPrice > 0)
                  ? 'Free per token'
                  : 'Free'
              }
              tone="success"
            />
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
                  tone="warning"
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
            style={{ alignSelf: 'flex-start' }}
            error={
              modelQuery.data !== undefined && modelQuery.isError
                ? toApiError(modelQuery.error)
                : null
            }
          />
        </View>
      </View>

      {description ? (
        // Uncapped: vendor descriptions are routinely six-plus lines, and a
        // four-line cap with no expansion path simply deletes the rest for
        // sighted readers. Full text, selectable so it can be copied whole.
        <Text variant="callout" tone="secondary" selectable>
          {description}
        </Text>
      ) : null}

      {/* ----------------------------------------------------- pricing -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader
          title={`Pricing — per 1M tokens${isFreeVariant(model.id) ? ' (free variant)' : ''}`}
        />
        <Surface level="base" padding={theme.spacing.lg}>
          {blended === 0 ? (
            // Genuinely zero-priced (every side exactly 0): one "Free" stat
            // instead of three identical $0 figures that say nothing.
            <Stat
              label="Price"
              value="Free"
              tone="success"
              detail={
                isFreeVariant(model.id)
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
             */}
            <View
              accessible
              accessibilityLabel={`Supported parameters: ${supportedChips.slice(0, 24).join(', ')}${supportedChips.length > 24 ? `, and ${supportedChips.length - 24} more` : ''}`}
              style={styles.chipWrap}
            >
              <View
                style={styles.chipWrap}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                {...(Platform.OS === 'web'
                  ? ({ 'aria-hidden': true } as Record<string, unknown>)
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
                  {`+${supportedChips.length - 24} more — see the full list on openrouter.ai. `}
                </Text>
                {pageUrl ? (
                  <InlineLink
                    role="link"
                    label="View this model on openrouter.ai"
                    accessibilityHint="Opens openrouter.ai in browser"
                    onPress={openModelPage}
                  />
                ) : null}
              </View>
            ) : null}
          </Surface>
        </Section>
      ) : null}

      {/* ---------------------------------------------------- providers -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Providers" />
        <Text variant="caption" tone="tertiary">
          Sorted cheapest first by published list price, endpoints without a complete price last.
          OpenRouter chooses the provider when a request runs, weighted among providers in good
          standing and subject to routing settings — the provider and price reached can differ from
          this public list.
        </Text>
        {isOfflinePending(endpointsQuery.isPending, endpointsQuery.fetchStatus, online) ? (
          <ErrorState
            compact
            error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
            onRetry={() => void endpointsQuery.refetch()}
            busy={endpointsQuery.isFetching || endpointsQuery.fetchStatus === 'paused'}
          />
        ) : endpointsQuery.isPending ? (
          <SkeletonList rows={3} />
        ) : endpointsNotFound || providers.length === 0 ? (
          // A settled 404 and a genuinely empty list are different answers
          // and say so: on a 404 the server returned an error, not an empty
          // list, and retained rows from an earlier fetch must not mask it.
          // Either way the reader can re-ask in place — Try again, or
          // pull-to-refresh / the web Refresh, which re-reads endpoints.
          <Surface level="base" padding={theme.spacing.lg}>
            <Text variant="bodyStrong">No providers published</Text>
            <Text variant="callout" tone="secondary" style={styles.paragraphTop}>
              {endpointsNotFound
                ? "OpenRouter could not find this model's endpoint list — it may have been retired — so the app cannot compare providers here."
                : 'OpenRouter returned no endpoint list for this model, so the app cannot compare providers.'}{' '}
              The live provider list and its pricing are on the model page at openrouter.ai. Pull to
              refresh to ask again.
            </Text>
            <View style={styles.providerSurfaceActions}>
              <Button
                variant="secondary"
                size="sm"
                label="Try again"
                onPress={() => void endpointsQuery.refetch()}
                accessibilityHint="Asks OpenRouter for this model's providers again"
              />
              {pageUrl ? (
                <InlineLink
                  role="link"
                  label="View this model on openrouter.ai"
                  accessibilityHint="Opens openrouter.ai in browser"
                  onPress={openModelPage}
                />
              ) : null}
            </View>
          </Surface>
        ) : endpointsQuery.isError && endpointsQuery.error && endpointsQuery.data === undefined ? (
          <ErrorState
            compact
            error={toApiError(endpointsQuery.error)}
            onRetry={() => void endpointsQuery.refetch()}
            busy={endpointsQuery.isFetching || endpointsQuery.fetchStatus === 'paused'}
          />
        ) : (
          <>
            {endpointsQuery.isError ? (
              <PartialNotice
                failedCount={1}
                noun="refresh"
                onRetry={() => void endpointsQuery.refetch()}
              />
            ) : null}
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
                  priceLabel={cheapestPriceLabel(providers, index)}
                  modelContext={model.context_length}
                  icons={providerIcons}
                  focused={focused}
                  online={online}
                  headRef={(node) => {
                    if (node) providerHeadRefs.current.set(index, node);
                    else providerHeadRefs.current.delete(index);
                  }}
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
                  // Every platform now defers focus to the first new head:
                  // iOS the moment it mounts, the rest when the reveal
                  // settles — which also lands focus safely before the
                  // 36-cap swaps this button for the external link.
                  pendingFocusRankRef.current = { rank: firstNewRank, modelId };
                }}
                accessibilityHint="Shows the next providers by price"
              />
            ) : hiddenProviderCount > 0 ? (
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

      {/* -------------------------------------------------- benchmarks -- */}
      {benchmarks.length > 0 ? (
        <Section gap={theme.spacing.sm}>
          <SectionHeader title={benchmarksTitle} />
          <BenchmarkCard rows={benchmarks} />
          {benchmarkOverflow > 0 ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text variant="caption" tone="tertiary">
                {benchmarkOverflow} further result{benchmarkOverflow === 1 ? '' : 's'} not shown.
                The full set is on the model page at openrouter.ai.
              </Text>
              {pageUrl ? (
                <InlineLink
                  role="link"
                  label="View this model on openrouter.ai"
                  accessibilityHint="Opens openrouter.ai in browser"
                  onPress={openModelPage}
                />
              ) : null}
            </View>
          ) : null}
        </Section>
      ) : null}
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
function CopyableText({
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
          if (stillCurrent()) setCopied(false);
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
      <Icon name="copy" size={14} tone="tertiary" />
    </Pressable>
  );
}

/**
 * Benchmark rows (see `benchmarkRows` for the ordering). Only the 0..100
 * Artificial Analysis rows get the visual scale claim — the mini-bar
 * normalised to 0..100, the `/100` suffix, "out of 100" for a screen
 * reader. Every other row renders as a plain label/value pair with its own
 * scale unstated, exactly as the pre-bar FactCard did: a Design Arena ELO
 * is `1,150`, not `1.15K/100` under a full bar.
 */
function BenchmarkCard({ rows }: { rows: readonly BenchmarkRowData[] }) {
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
              numberOfLines={2}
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
}

/** A card of label/value rows, separated by hairlines rather than boxed twice. */
function FactCard({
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
}

function ProviderCard({
  provider,
  rank,
  priceLabel,
  modelContext,
  icons,
  focused,
  online,
  headRef,
}: {
  provider: ProviderRow;
  rank: number;
  /** `Cheapest` / `Joint cheapest` for the lowest blended price, else `null`. */
  priceLabel: string | null;
  modelContext: number | null;
  icons: ProviderIconMap;
  /** Hoisted screen-root signals, forwarded so the logo never subscribes. */
  focused: boolean;
  online: boolean;
  headRef?: React.Ref<View>;
}) {
  const theme = useTheme();

  // Routed through `src/lib/format`, not `.toFixed(0)` — a positive rate must
  // never round to a false "0 tok/s", and the house rule is that no number is
  // formatted outside this module.
  const meta = [
    provider.latency !== null ? formatDuration(provider.latency) : null,
    provider.throughput !== null ? formatRate(provider.throughput, 'tok/s') : null,
    provider.quantization,
  ].filter((part): part is string => part !== null);

  // An endpoint that accepts fewer tokens than the model advertises is a real
  // reason to route elsewhere, so it is called out rather than buried.
  const truncated =
    provider.contextLength !== null &&
    modelContext !== null &&
    modelContext > 0 &&
    provider.contextLength < modelContext;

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
            provider.input === null ? null : `input ${formatPricePer1M(provider.input)}`,
            provider.output === null ? null : `output ${formatPricePer1M(provider.output)}`,
            provider.latency === null ? null : `latency ${formatDuration(provider.latency)}`,
            provider.throughput === null
              ? null
              : `throughput ${formatRate(provider.throughput, 'tok/s')}`,
            provider.quantization,
            // The chip facts the sighted card shows, spoken here so the head
            // stop carries the whole routing decision — status, output
            // limit, caching, tool choice and any conditional-rate override
            // — instead of stranding them as loose stops after Copy tag.
            provider.status ? sentenceCaseStatus(provider.status) : null,
            provider.maxCompletionTokens === null
              ? null
              : `limited to ${formatTokens(provider.maxCompletionTokens)} output tokens`,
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
            <VendorLogo
              vendor={provider.name}
              kind="provider"
              size={32}
              icons={icons}
              focused={focused}
              online={online}
            />
            <View style={styles.providerTitle}>
              <Text variant="bodyStrong" numberOfLines={2}>
                {provider.name}
              </Text>
              {meta.length > 0 ? (
                <Text variant="caption" tone="tertiary" numberOfLines={2}>
                  {meta.join(' · ')}
                </Text>
              ) : null}
            </View>
            <View style={styles.providerPrice}>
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
                  numberOfLines={2}
                  style={styles.providerPriceCaption}
                >
                  / 1M blended (1M in + 1M out)
                </Text>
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
         * Visual only: every fact here is already in the spoken head
         * summary above, so AT stops at the head and Copy tag.
         */}
        <View
          style={styles.chipWrap}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
        >
          {priceLabel ? <Chip label={priceLabel} tone="success" /> : null}
          {truncated && provider.contextLength !== null ? (
            <Chip
              label={`Limited to ${formatTokens(provider.contextLength)} context`}
              tone="warning"
            />
          ) : null}
          {provider.maxCompletionTokens !== null ? (
            <Chip
              label={`Limited to ${formatTokens(provider.maxCompletionTokens)} output`}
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

        {/* Visual duplicate of the head's in/out figures — hidden from AT
            with the chips so the card is two stops, not nine. */}
        <Text
          variant="caption"
          tone="tertiary"
          tabular
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
        >
          {provider.blended === null
            ? provider.input === null && provider.output === null
              ? 'This endpoint publishes no per-token price.'
              : `Input ${provider.input === null ? 'not published' : formatPricePer1M(provider.input)} · Output ${provider.output === null ? 'not published' : formatPricePer1M(provider.output)}`
            : `In ${formatPricePer1M(provider.input)} · Out ${formatPricePer1M(provider.output)}`}
        </Text>
      </View>
    </Surface>
  );
}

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
  providerHead: { flexDirection: 'row', alignItems: 'center', gap: Spacing.md },
  providerTitle: { flex: 1, minWidth: 0, gap: Spacing.xxs },
  providerPrice: { alignItems: 'flex-end' },
  providerPriceCaption: { textAlign: 'right' },
});
