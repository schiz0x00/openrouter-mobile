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
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { blendedPerMillion, isFreeVariant, pricePerMillion, vendorOf } from '../(tabs)/models';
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
  SkeletonStats,
  Stat,
  Surface,
  Text,
  type TextTone,
} from '../../components/ui';
import { VendorLogo } from '../../components/VendorLogo';
import { useModel, useModelEndpoints, useProviderIcons } from '../../hooks/queries';
import { FreshnessNote } from '../../components/FreshnessNote';
import { ApiError, toApiError } from '../../lib/api/errors';
import { modelPageUrl } from '../../lib/api/capabilities';
import { openExternal } from '../../lib/external';
import { useIsOnline } from '../../hooks/useTabWarm';
import type { ModelEndpoint, Model, ModelPricingOverride } from '../../lib/api/schemas';
import type { ProviderIconMap } from '../../lib/catalog/vendorLogos';
import { formatDayLabel } from '../../lib/format/dates';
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
 * path parameter. One decode pass covers both the encoded (web) and already
 * decoded (native) shapes; a decoded value contains no `%` and passes through.
 */
function decodeModelId(value: string): string {
  if (!value) return '';
  // expo-router already decodes params once; a second decode would amplify
  // double-encoded traversals (..%252F...). Defense in depth: dot/empty
  // segments are rejected by encodeModelId at fetch time regardless.
  return value;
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
function describeOverride(override: ModelPricingOverride): string | null {
  const parts: string[] = [];
  if (override.min_prompt_tokens !== null && override.min_prompt_tokens > 0) {
    parts.push(`At or above ${formatTokens(override.min_prompt_tokens)} prompt tokens`);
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
  if (override.utc_days && override.utc_days.length > 0) {
    const days = override.utc_days.map((day) => day.charAt(0).toUpperCase() + day.slice(1));
    parts.push(days.length === 7 ? 'Every day' : `On ${days.join(', ')}`);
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
function benchmarkRows(benchmarks: Record<string, unknown> | null | undefined): BenchmarkRowData[] {
  if (!benchmarks) return [];
  const rows: BenchmarkRowData[] = [];

  for (const [group, groupValue] of Object.entries(benchmarks)) {
    const groupLabel = BENCHMARK_LABELS[group] ?? humanizeKey(group);
    const isArtificialAnalysis = group === 'artificial_analysis';
    const scale: BenchmarkScale = isArtificialAnalysis ? 'percent100' : 'other';

    if (typeof groupValue === 'number') {
      if (Number.isFinite(groupValue))
        rows.push({ label: groupLabel, value: groupValue, groupLabel, scale });
      continue;
    }
    if (typeof groupValue !== 'object' || groupValue === null || Array.isArray(groupValue))
      continue;

    for (const [metric, raw] of Object.entries(groupValue as Record<string, unknown>)) {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
      if (!Number.isFinite(n)) continue;
      const metricLabel = BENCHMARK_LABELS[metric] ?? humanizeKey(metric);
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
 * Uptime is returned inconsistently across the endpoint payload — sometimes a
 * 0..1 fraction, sometimes a 0..100 percentage. Values at or below 1 are read
 * as a fraction, which is the only reading under which a lone `1` means "100%
 * up" rather than "1% up". `null` — not `0` — is OpenRouter's "not measured"
 * sentinel: verified live, unmeasured providers send `uptime_last_30m: null`.
 */
function normalizeUptime(value: number | null | undefined): number | null {
  const n = nonNegative(value);
  if (n === null) return null;
  return n <= 1 ? n : n / 100;
}

function toProviderRow(endpoint: ModelEndpoint, index: number): ProviderRow {
  const input = pricePerMillion(endpoint.pricing?.prompt);
  const output = pricePerMillion(endpoint.pricing?.completion);
  const uptime30m = normalizeUptime(endpoint.uptime_last_30m);
  const uptime1d = normalizeUptime(endpoint.uptime_last_1d);

  return {
    key: endpoint.tag ?? endpoint.name ?? `${endpoint.provider_name ?? 'provider'}-${index}`,
    name: endpoint.provider_name ?? endpoint.name ?? 'Unnamed provider',
    tag: endpoint.tag ?? null,
    quantization:
      endpoint.quantization && endpoint.quantization.length > 0 ? endpoint.quantization : null,
    latency: positive(endpoint.latency_last_30m),
    throughput: positive(endpoint.throughput_last_30m),
    status: endpoint.status && endpoint.status.length > 0 ? endpoint.status : null,
    contextLength: positive(endpoint.context_length),
    maxCompletionTokens: positive(endpoint.max_completion_tokens),
    implicitCaching: endpoint.supports_implicit_caching === true,
    toolChoice: endpoint.supports_tool_choice,
    hasOverride: (endpoint.pricing?.overrides?.length ?? 0) > 0,
    uptime: uptime30m ?? uptime1d,
    uptimeWindow: uptime30m !== null ? '30m' : uptime1d !== null ? '1d' : null,
    input,
    output,
    blended: input !== null && output !== null ? input + output : null,
  };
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
 * Whether a status string is a live-state claim. Green is reserved for this
 * and the cheapest-price chip — every other tag on the card takes the single
 * neutral treatment, so colour on this row keeps meaning exactly two things.
 */
function isLiveStatus(status: string): boolean {
  const s = status.toLowerCase();
  return s.includes('live') || s.includes('online') || s.includes('operational');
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
  if (lowest === null) return null;
  if (rows[index]?.blended !== lowest) return null;
  const tied = rows.filter((row) => row.blended === lowest).length;
  return tied > 1 ? 'Joint cheapest' : 'Cheapest';
}

/* --------------------------------------------------------------- screen -- */

export default function ModelDetailScreen() {
  const theme = useTheme();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const rawId = Array.isArray(params.id) ? params.id[0] : params.id;
  const modelId = useMemo(() => decodeModelId(rawId ?? ''), [rawId]);

  const modelQuery = useModel(modelId || null);
  const endpointsQuery = useModelEndpoints(modelId || null);
  const online = useIsOnline();
  const model = modelQuery.data;
  // One icons-map build hoisted here and handed to every logo on the screen,
  // rather than each ProviderCard subscribing to the query itself.
  const providerIcons = useProviderIcons();
  // Incremental reveal: each press mounts at most one more page of cards, so
  // a 60-endpoint model never commits 800+ views in a single tap.
  const [revealedCount, setRevealedCount] = useState(PROVIDER_CARD_LIMIT);
  const [prevModelId, setPrevModelId] = useState(modelId);
  if (prevModelId !== modelId) {
    setPrevModelId(modelId);
    setRevealedCount(PROVIDER_CARD_LIMIT);
  }

  const providers = useMemo(() => {
    const list = endpointsQuery.data ?? [];
    return list.map(toProviderRow).sort(byPrice);
  }, [endpointsQuery.data]);
  const visibleProviders = providers.slice(0, revealedCount);
  const hiddenProviderCount = providers.length - visibleProviders.length;

  const benchmarkData = useMemo(() => benchmarkRows(model?.benchmarks), [model?.benchmarks]);
  const benchmarks = benchmarkData.slice(0, BENCHMARK_LIMIT);
  const benchmarkOverflow = Math.max(0, benchmarkData.length - BENCHMARK_LIMIT);

  if (!modelId) {
    return (
      <Screen testID="model-detail-screen">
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
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={() => void modelQuery.refetch()}
          busy={modelQuery.isFetching}
        />
      </Screen>
    );
  }

  if (!model && modelQuery.isPending) {
    return (
      <Screen testID="model-detail-screen">
        <View style={styles.block}>
          <SkeletonStats count={1} />
        </View>
        <View style={styles.block}>
          <SkeletonList rows={4} />
        </View>
        <View style={styles.block}>
          <SkeletonList rows={3} />
        </View>
      </Screen>
    );
  }

  if (!model) {
    return (
      <Screen testID="model-detail-screen">
        {modelQuery.error ? (
          <ErrorState
            error={toApiError(modelQuery.error)}
            onRetry={() => void modelQuery.refetch()}
            busy={modelQuery.isFetching}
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

  const vendor = vendorOf(model.id);
  const free = isFreeVariant(model.id);
  const inputModalities = model.architecture?.input_modalities ?? [];
  const outputModalities = model.architecture?.output_modalities ?? [];
  const parameters = model.supported_parameters ?? [];
  const efforts = model.reasoning?.supported_efforts ?? [];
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
  const overrides = (model.pricing?.overrides ?? []).filter((o) => describeOverride(o) !== null);
  const overrideRows = overrides.flatMap((o) => {
    const label = describeOverride(o);
    if (label === null) return [];
    const inPrice = pricePerMillion(o.prompt);
    const outPrice = pricePerMillion(o.completion);
    if (inPrice === null && outPrice === null) return [];
    return [
      {
        label,
        // A missing side is dropped rather than rendered "$0.00 out".
        value: [
          inPrice === null ? null : `in ${formatPricePer1M(inPrice)}`,
          outPrice === null ? null : `out ${formatPricePer1M(outPrice)}`,
        ]
          .filter((part): part is string => part !== null)
          .join(' · '),
        tone: 'secondary' as TextTone,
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
        (!o.utc_days || o.utc_days.length === 0)
    );
  const prompt = pricePerMillion(model.pricing?.prompt);
  const completion = pricePerMillion(model.pricing?.completion);
  const blended = blendedPerMillion(model);

  // One caption string, assembled here so the conditional sentences cannot
  // drift apart in JSX: the threshold sentence only when a token-threshold
  // override makes it true, and the web-search sentence only for the models
  // that actually carry a web_search price (most do not).
  const pricingCaption = `${
    lowestThreshold !== null
      ? lowestThresholdIsUnconditional
        ? `Base rate, for requests under ${formatTokens(lowestThreshold)} prompt tokens; a higher rate applies at or above it. `
        : `Base rate, for requests under ${formatTokens(lowestThreshold)} prompt tokens when no other condition applies. `
      : 'List rates, before provider routing. '
  }${
    hasWebSearchPrice ? 'Web search is a flat fee per call. ' : ''
  }The figures OpenRouter actually bills may differ — a listed rate is a list price, and your account rate is what is charged.`;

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
    ...(model.knowledge_cutoff
      ? [{ label: 'Knowledge cutoff', value: formatDayLabel(model.knowledge_cutoff) }]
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

  const description = model.description?.trim() ? model.description.trim() : null;
  // AA rows shed their prefix, so when every row is AA the header carries the
  // name instead; a mixed set keeps the plain heading and per-row attribution.
  const benchmarksTitle =
    benchmarkData.length > 0 &&
    benchmarkData.every((row) => row.groupLabel === 'Artificial Analysis')
      ? 'Artificial Analysis benchmarks'
      : 'Benchmarks';

  const vendorMeta = [
    vendor,
    model.canonical_slug && model.canonical_slug !== model.id
      ? `canonical: ${model.canonical_slug}`
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');

  return (
    <Screen
      testID="model-detail-screen"
      onRefresh={() => void Promise.all([modelQuery.refetch(), endpointsQuery.refetch()])}
      refreshing={modelQuery.isRefetching || endpointsQuery.isRefetching}
    >
      <Stack.Screen options={{ title: model.name ?? vendor }} />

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
          <VendorLogo vendor={vendor} size={36} icons={providerIcons} />
          <View style={styles.headerText}>
            <CopyableText
              value={model.id}
              numberOfLines={2}
              accessibilityLabel={`Copy model ID ${model.id}`}
            />
            <Text variant="caption" tone="tertiary" numberOfLines={1}>
              {vendorMeta}
            </Text>
          </View>
        </View>
        <View style={styles.chipRow}>
          {free ? <Chip label="Free" tone="neutral" /> : null}
          {/*
           * 28 of 464 live models carry an `expiration_date`. A model that is
           * scheduled for removal is the one fact on this page that changes a
           * decision — nobody builds on one that is going away — and the field
           * was unreadable before (it arrived as a date string into a numeric
           * coercion), so it is shown rather than left on the floor.
           */}
          {model.expiration_date ? (
            <Chip label={`Retiring ${formatDayLabel(model.expiration_date)}`} tone="warning" />
          ) : null}
          {model.created ? (
            <Text variant="caption" tone="tertiary">
              Added {formatDayLabel(new Date(model.created * 1000))}
            </Text>
          ) : null}
          <FreshnessNote
            timestamp={modelQuery.dataUpdatedAt || null}
            suffix=""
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
        <SectionHeader title={`Pricing — per 1M tokens${free ? ' (free variant)' : ''}`} />
        <Surface level="base" padding={theme.spacing.lg}>
          {blended === 0 ? (
            // Genuinely zero-priced (every side exactly 0): one "Free" stat
            // instead of three identical $0 figures that say nothing.
            <Stat label="Price" value="Free" detail="No charge per token on this variant" tabular />
          ) : (
            <View style={[styles.statRow, { gap: theme.spacing.md }]}>
              <Stat
                label="Input"
                value={prompt === null ? 'Not priced' : formatPricePer1M(prompt)}
                tone={prompt === null ? 'tertiary' : 'primary'}
                tabular
                style={styles.statCell}
              />
              <Stat
                label="Output"
                value={completion === null ? 'Not priced' : formatPricePer1M(completion)}
                tone={completion === null ? 'tertiary' : 'primary'}
                tabular
                style={styles.statCell}
              />
              <Stat
                label="Blended"
                value={blended === null ? 'Not priced' : formatPricePer1M(blended)}
                tone={blended === null ? 'tertiary' : 'primary'}
                detail="1M in + 1M out"
                tabular
                style={styles.statCell}
              />
            </View>
          )}
        </Surface>
        {secondaryPriceItems.length > 0 ? <FactCard items={secondaryPriceItems} /> : null}
        <Text variant="caption" tone="tertiary">
          {pricingCaption}
        </Text>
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
            <View style={styles.chipWrap}>
              {[...parameters, ...efforts.map((effort) => `reasoning:${effort}`)].map(
                (parameter) => (
                  <Chip key={parameter} label={parameter} tone="neutral" />
                )
              )}
            </View>
          </Surface>
        </Section>
      ) : null}

      {/* ---------------------------------------------------- providers -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Providers" />
        <Text variant="caption" tone="tertiary">
          Cheapest first, by list price, with any endpoint that has no complete published price
          last. OpenRouter picks one of these at request time — the price and recent uptime here are
          what routing is choosing between. Rates are base rates: a provider that charges more above
          a prompt-token threshold is marked.
        </Text>
        {isOfflinePending(endpointsQuery.isPending, endpointsQuery.fetchStatus, online) ? (
          <ErrorState
            compact
            error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
            onRetry={() => void endpointsQuery.refetch()}
            busy={endpointsQuery.isFetching}
          />
        ) : endpointsQuery.isPending ? (
          <SkeletonList rows={3} />
        ) : endpointsQuery.isError && endpointsQuery.error && endpointsQuery.data === undefined ? (
          <ErrorState
            compact
            error={toApiError(endpointsQuery.error)}
            onRetry={() => void endpointsQuery.refetch()}
            busy={endpointsQuery.isFetching}
          />
        ) : providers.length === 0 ? (
          <Surface level="base" padding={theme.spacing.lg}>
            <Text variant="bodyStrong">No providers published</Text>
            <Text variant="callout" tone="secondary" style={styles.paragraphTop}>
              OpenRouter returned no endpoint list for this model, so the app cannot compare
              providers. The live provider list and its pricing is on the model page at
              openrouter.ai.
            </Text>
            <InlineLink
              role="link"
              label="View this model on openrouter.ai"
              onPress={() => openExternal(modelPageUrl(model.id))}
            />
          </Surface>
        ) : (
          <>
            {endpointsQuery.isError ? (
              <PartialNotice
                failedCount={1}
                noun="refresh"
                onRetry={() => void endpointsQuery.refetch()}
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
                />
              ))}
            </View>
            {hiddenProviderCount > 0 ? (
              <Button
                variant="ghost"
                label={`Show ${Math.min(PROVIDER_CARD_LIMIT, hiddenProviderCount)} more providers`}
                onPress={() => setRevealedCount((c) => c + PROVIDER_CARD_LIMIT)}
                accessibilityHint="Shows the next providers by price"
              />
            ) : providers.length > PROVIDER_CARD_LIMIT ? (
              <Button
                variant="ghost"
                label="Show fewer providers"
                onPress={() => setRevealedCount(PROVIDER_CARD_LIMIT)}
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
                {benchmarkOverflow} further {benchmarkOverflow === 1 ? 'index is' : 'indices are'}{' '}
                not shown. The full set is on the model page at openrouter.ai.
              </Text>
              <InlineLink
                role="link"
                label="View this model on openrouter.ai"
                onPress={() => openExternal(modelPageUrl(model.id))}
              />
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
  numberOfLines = 1,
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

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const copy = () => {
    void Clipboard.setStringAsync(value)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        announce('Copied to clipboard');
        void haptics.selection();
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
      })
      .catch(() => {
        announce('Copy failed — the clipboard refused the copy');
        setCopied(false);
      });
  };

  return (
    <Pressable
      onPress={copy}
      accessibilityRole="button"
      accessibilityLabel={copied ? 'Copied' : accessibilityLabel}
      accessibilityHint="Copies this identifier"
      style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
        styles.copyable,
        { minHeight: theme.spacing.xxl + theme.spacing.xl, justifyContent: 'center' },
        pressed ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
      ]}
    >
      <Text variant="mono" tone={tone} numberOfLines={numberOfLines}>
        {copied ? 'Copied' : value}
      </Text>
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
              numberOfLines={1}
              style={styles.benchmarkLabel}
            >
              {row.label}
            </Text>
            <View
              style={[
                styles.benchmarkTrack,
                { borderRadius: theme.radius.pill, backgroundColor: theme.colors.surfacePressed },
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
}: {
  provider: ProviderRow;
  rank: number;
  /** `Cheapest` / `Joint cheapest` for the lowest blended price, else `null`. */
  priceLabel: string | null;
  modelContext: number | null;
  icons: ProviderIconMap;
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
              ? 'price not published'
              : `${formatPricePer1M(provider.blended)} for 1M input and 1M output tokens`,
            provider.input === null ? null : `input ${formatPricePer1M(provider.input)}`,
            provider.output === null ? null : `output ${formatPricePer1M(provider.output)}`,
            provider.latency === null ? null : `latency ${formatDuration(provider.latency)}`,
            provider.uptime === null
              ? 'uptime not reported'
              : `uptime ${formatPercentValue(provider.uptime * 100)} over ${provider.uptimeWindow}`,
            truncated && provider.contextLength !== null
              ? `context limited to ${formatTokens(provider.contextLength)} tokens`
              : null,
          ]
            .filter(Boolean)
            .join(', ')}
        >
          <View style={styles.providerHead}>
            <VendorLogo vendor={provider.name} kind="provider" size={32} icons={icons} />
            <View style={styles.providerTitle}>
              <Text variant="bodyStrong" numberOfLines={1}>
                {provider.name}
              </Text>
              {meta.length > 0 ? (
                <Text variant="caption" tone="tertiary" numberOfLines={1}>
                  {meta.join(' · ')}
                </Text>
              ) : null}
            </View>
            <View style={styles.providerPrice}>
              <Text variant="callout" tabular>
                {provider.blended === null ? 'Not priced' : formatPricePer1M(provider.blended)}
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
              <Text variant="micro" tone="tertiary" tabular>
                {provider.uptime === null
                  ? 'uptime unknown'
                  : `${formatPercentValue(provider.uptime * 100)} up · ${provider.uptimeWindow}`}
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
          <View style={{ marginLeft: 32 + theme.spacing.md }}>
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
         */}
        <View style={styles.chipWrap}>
          {priceLabel ? <Chip label={priceLabel} tone="success" /> : null}
          {truncated && provider.contextLength !== null ? (
            <Chip label={`${formatTokens(provider.contextLength)} context`} tone="neutral" />
          ) : null}
          {provider.implicitCaching ? <Chip label="Implicit caching" tone="neutral" /> : null}
          {provider.toolChoice === true ? <Chip label="Tool choice" tone="neutral" /> : null}
          {provider.hasOverride ? (
            <Chip label="Higher rate on long context" tone="neutral" />
          ) : null}
          {provider.status ? (
            <Chip
              label={sentenceCaseStatus(provider.status)}
              tone={isLiveStatus(provider.status) ? 'success' : 'neutral'}
            />
          ) : null}
        </View>

        <Text variant="caption" tone="tertiary" tabular>
          {provider.blended === null
            ? provider.input === null && provider.output === null
              ? 'This endpoint publishes no per-token price.'
              : `Input ${provider.input === null ? 'n/a' : formatPricePer1M(provider.input)} · Output ${
                  provider.output === null ? 'n/a' : formatPricePer1M(provider.output)
                } · no combined price, because OpenRouter did not publish both`
            : `Input ${formatPricePer1M(provider.input)} · Output ${formatPricePer1M(
                provider.output
              )} · total above is both, per 1M`}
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
  copyable: { alignSelf: 'flex-start', maxWidth: '100%' },
  chipRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.sm },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.xs + Spacing.xxs },
  statRow: { flexDirection: 'row' },
  statCell: { flex: 1 },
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
  benchmarkTrack: { flex: 1, height: Spacing.xs, overflow: 'hidden' },
  benchmarkFill: { height: '100%' },
  benchmarkValue: { flex: 0.8, textAlign: 'right' },
  providerList: { gap: Spacing.sm },
  provider: {},
  providerHead: { flexDirection: 'row', alignItems: 'center', gap: Spacing.md },
  providerTitle: { flex: 1, minWidth: 0, gap: Spacing.xxs },
  providerPrice: { alignItems: 'flex-end' },
  providerPriceCaption: { textAlign: 'right' },
});
