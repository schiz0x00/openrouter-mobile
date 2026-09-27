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
 *   3. **Providers**, ranked cheapest first. This is the genuinely
 *      differentiating section and the reason the screen exists — nothing else
 *      in the app can tell you which of the four providers behind a model is
 *      both the cheapest and the fastest right now.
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

import { Stack, useLocalSearchParams } from 'expo-router';
import React, { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';

import {
  blendedPerMillion,
  formatPerMillion,
  isFreeVariant,
  pricePerMillion,
  vendorOf,
} from '../(tabs)/models';
import {
  Avatar,
  Chip,
  EmptyState,
  ErrorState,
  Screen,
  Section,
  SectionHeader,
  SkeletonList,
  SkeletonStats,
  Surface,
  Text,
  type TextTone,
} from '../../components/ui';
import { useModel, useModelEndpoints } from '../../hooks/queries';
import { toApiError } from '../../lib/api/errors';
import type { ModelEndpoint, Model } from '../../lib/api/schemas';
import { formatDayLabel, formatLastUpdated } from '../../lib/format/dates';
import {
  formatDuration,
  formatMoney,
  formatPercentValue,
  formatTokens,
} from '../../lib/format/numbers';
import { useTheme } from '../../theme/ThemeProvider';

/**
 * Model ids are `author/slug` and the `:free` variants carry a third segment,
 * so the id contains characters that have to survive the trip through a URL
 * path parameter. One decode pass covers both the encoded (web) and already
 * decoded (native) shapes; a decoded value contains no `%` and passes through.
 */
function decodeModelId(value: string): string {
  if (!value) return '';
  try {
    return value.includes('%') ? decodeURIComponent(value) : value;
  } catch {
    return value;
  }
}

/* ------------------------------------------------------------- pricing -- */

/**
 * Surcharges beyond prompt/completion, in the order they appear on a bill.
 * Only non-zero entries are rendered — a wall of `$0.00` rows is noise, and the
 * absence of a row is what "this model does not charge for X" looks like.
 */
const PRICE_EXTRAS: readonly { key: string; label: string }[] = [
  { key: 'input_cache_read', label: 'Cache read' },
  { key: 'input_cache_write', label: 'Cache write' },
  { key: 'input_cache_write_1h', label: 'Cache write, 1h TTL' },
  { key: 'input_audio_cache', label: 'Audio cache read' },
  { key: 'internal_reasoning', label: 'Reasoning tokens' },
  { key: 'image', label: 'Image input' },
  { key: 'image_output', label: 'Image output' },
  { key: 'audio', label: 'Audio input' },
  { key: 'audio_output', label: 'Audio output' },
  { key: 'web_search', label: 'Web search' },
];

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

function formatIndex(value: number): string {
  return Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(1);
}

/**
 * Flattens the open-shaped `benchmarks` object into label/value rows.
 *
 * The shape is `{ group: { metric: number } }` in practice, but the schema
 * admits anything, so this reads defensively and simply returns fewer rows when
 * there is less to say. It never invents a row and never renders a dash.
 */
function benchmarkRows(
  benchmarks: Record<string, unknown> | null | undefined
): { label: string; value: string }[] {
  if (!benchmarks) return [];
  const rows: { label: string; value: string }[] = [];

  for (const [group, groupValue] of Object.entries(benchmarks)) {
    const groupLabel = BENCHMARK_LABELS[group] ?? humanizeKey(group);

    if (typeof groupValue === 'number') {
      if (Number.isFinite(groupValue))
        rows.push({ label: groupLabel, value: formatIndex(groupValue) });
      continue;
    }
    if (typeof groupValue !== 'object' || groupValue === null || Array.isArray(groupValue))
      continue;

    for (const [metric, raw] of Object.entries(groupValue as Record<string, unknown>)) {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
      if (!Number.isFinite(n)) continue;
      const metricLabel = BENCHMARK_LABELS[metric] ?? humanizeKey(metric);
      rows.push({ label: `${groupLabel} · ${metricLabel}`, value: formatIndex(n) });
    }
  }

  return rows;
}

/* ------------------------------------------------------------ providers -- */

interface ProviderRow {
  key: string;
  name: string;
  quantization: string | null;
  latency: number | null;
  throughput: number | null;
  status: string | null;
  contextLength: number | null;
  maxCompletionTokens: number | null;
  implicitCaching: boolean;
  toolChoice: boolean;
  /** 0..1 uptime over the trailing 30 minutes (1 day as a fallback), or `null`. */
  uptime: number | null;
  uptimeWindow: '30m' | '1d' | null;
  input: number | null;
  output: number | null;
  blended: number | null;
}

/** A positive finite metric, or `null` — the payload pads with zeros and nulls. */
function positive(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/**
 * Uptime is returned inconsistently across the endpoint payload — sometimes a
 * 0..1 fraction, sometimes a 0..100 percentage. Values at or below 1 are read
 * as a fraction, which is the only reading under which a lone `1` means "100%
 * up" rather than "1% up".
 */
function normalizeUptime(value: number | null | undefined): number | null {
  const n = positive(value);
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
    quantization:
      endpoint.quantization && endpoint.quantization.length > 0 ? endpoint.quantization : null,
    latency: positive(endpoint.latency_last_30m),
    throughput: positive(endpoint.throughput_last_30m),
    status: endpoint.status && endpoint.status.length > 0 ? endpoint.status : null,
    contextLength: positive(endpoint.context_length),
    maxCompletionTokens: positive(endpoint.max_completion_tokens),
    implicitCaching: endpoint.supports_implicit_caching === true,
    toolChoice: endpoint.supports_tool_choice === true,
    uptime: uptime30m ?? uptime1d,
    uptimeWindow: uptime30m !== null ? '30m' : uptime1d !== null ? '1d' : null,
    input,
    output,
    blended: input === null && output === null ? null : (input ?? 0) + (output ?? 0),
  };
}

/** Cheapest first; an endpoint with no published price sorts last, not first. */
function byPrice(a: ProviderRow, b: ProviderRow): number {
  const left = a.blended ?? Number.POSITIVE_INFINITY;
  const right = b.blended ?? Number.POSITIVE_INFINITY;
  if (left === right) return a.name.localeCompare(b.name);
  return left - right;
}

function statusTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  const s = status.toLowerCase();
  if (s.includes('down') || s.includes('offline') || s.includes('unavailable')) return 'danger';
  if (s.includes('degraded') || s.includes('partial') || s.includes('maintenance'))
    return 'warning';
  if (s.includes('live') || s.includes('online') || s.includes('operational')) return 'success';
  return 'neutral';
}

/* --------------------------------------------------------------- screen -- */

export default function ModelDetailScreen() {
  const theme = useTheme();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const rawId = Array.isArray(params.id) ? params.id[0] : params.id;
  const modelId = useMemo(() => decodeModelId(rawId ?? ''), [rawId]);

  const modelQuery = useModel(modelId || null);
  const endpointsQuery = useModelEndpoints(modelId || null);
  const model = modelQuery.data;

  const providers = useMemo(() => {
    const list = endpointsQuery.data ?? [];
    return list.map(toProviderRow).sort(byPrice);
  }, [endpointsQuery.data]);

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
  const requestPricing = pricePerMillion(model.pricing?.request);
  const extraPrices = PRICE_EXTRAS.flatMap((extra) => {
    const perToken = readPriceField(model, extra.key);
    return perToken !== null && perToken > 0 ? [{ label: extra.label, perToken }] : [];
  });
  const prompt = pricePerMillion(model.pricing?.prompt);
  const completion = pricePerMillion(model.pricing?.completion);
  const blended = blendedPerMillion(model);

  return (
    <Screen
      testID="model-detail-screen"
      onRefresh={() => void modelQuery.refetch()}
      refreshing={modelQuery.isRefetching}
    >
      <Stack.Screen options={{ title: model.name ?? vendor }} />

      {/* ------------------------------------------------------- header -- */}
      <View style={styles.header}>
        <Avatar label={vendor} size={48} />
        <View style={styles.headerText}>
          <Text variant="title1" numberOfLines={2}>
            {model.name ?? model.id}
          </Text>
          <Text variant="mono" tone="tertiary" numberOfLines={1} style={styles.mono}>
            {model.id}
          </Text>
          {model.canonical_slug && model.canonical_slug !== model.id ? (
            <Text variant="caption" tone="tertiary" numberOfLines={1}>
              canonical: {model.canonical_slug}
            </Text>
          ) : null}
        </View>
        <View style={styles.chipRow}>
          {free ? <Chip label="Free" tone="success" /> : null}
          {model.created ? (
            <Text variant="caption" tone="tertiary">
              Added {formatDayLabel(new Date(model.created * 1000))}
            </Text>
          ) : null}
          <Text variant="caption" tone="tertiary">
            {formatLastUpdated(modelQuery.dataUpdatedAt)}
          </Text>
        </View>
      </View>

      {/* ----------------------------------------------------- pricing -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title={`Pricing — per 1M tokens${free ? ' (free variant)' : ''}`} />
        <FactCard
          items={[
            {
              label: 'Input',
              value: prompt === null ? 'Not priced' : formatMoney(prompt),
              tone: prompt === null ? 'tertiary' : 'primary',
            },
            {
              label: 'Output',
              value: completion === null ? 'Not priced' : formatMoney(completion),
              tone: completion === null ? 'tertiary' : 'primary',
            },
            ...extraPrices.map((row) => ({
              label: row.label,
              value: formatPerMillion(row.perToken),
            })),
            {
              label: 'Blended, 1M in + 1M out',
              value: blended === null ? 'Not priced' : formatMoney(blended),
              tone: 'secondary' as TextTone,
            },
            ...(requestPricing !== null && requestPricing !== 0
              ? [{ label: 'Flat rate, per request', value: formatMoney(requestPricing) }]
              : []),
          ]}
        />
        <Text variant="caption" tone="tertiary">
          List rates, before provider routing. A flat per-request price, where one exists, is in US
          dollars per call, not per token.
        </Text>
      </Section>

      {/* ------------------------------------------------- capabilities -- */}
      <Section gap={theme.spacing.sm}>
        <SectionHeader title="Capabilities" />
        <FactCard
          items={[
            {
              label: 'Context window',
              value: model.context_length > 0 ? formatTokens(model.context_length) : 'Not stated',
            },
            {
              label: 'Max output tokens',
              value:
                model.top_provider?.max_completion_tokens &&
                model.top_provider.max_completion_tokens > 0
                  ? formatTokens(model.top_provider.max_completion_tokens)
                  : 'Not stated',
            },
            {
              label: 'Input',
              value: inputModalities.length > 0 ? inputModalities.join(', ') : 'Not stated',
            },
            {
              label: 'Output',
              value: outputModalities.length > 0 ? outputModalities.join(', ') : 'Not stated',
            },
            ...(model.architecture?.tokenizer
              ? [{ label: 'Tokenizer', value: model.architecture.tokenizer }]
              : []),
            ...(model.architecture?.instruct_type
              ? [{ label: 'Instruct type', value: model.architecture.instruct_type }]
              : []),
            ...(model.knowledge_cutoff && model.knowledge_cutoff > 0
              ? [{ label: 'Knowledge cutoff', value: String(model.knowledge_cutoff) }]
              : []),
            ...(model.top_provider?.is_moderated !== null &&
            model.top_provider?.is_moderated !== undefined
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
          ]}
        />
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
          Cheapest first. OpenRouter picks one of these at request time — price, latency and uptime
          here are what routing is actually choosing between.
        </Text>
        {endpointsQuery.isPending ? (
          <SkeletonList rows={3} />
        ) : endpointsQuery.isError && endpointsQuery.error ? (
          <ErrorState
            compact
            error={toApiError(endpointsQuery.error)}
            onRetry={() => void endpointsQuery.refetch()}
          />
        ) : providers.length === 0 ? (
          <Surface level="base" padding={theme.spacing.lg}>
            <Text variant="bodyStrong">No providers published</Text>
            <Text variant="callout" tone="secondary" style={styles.paragraphTop}>
              OpenRouter returned no endpoint list for this model, so the app cannot compare
              providers. The live provider list and its pricing is on the model page at
              openrouter.ai.
            </Text>
          </Surface>
        ) : (
          <View style={styles.providerList}>
            {providers.map((provider, index) => (
              <ProviderCard
                key={provider.key}
                provider={provider}
                rank={index}
                cheapest={index === 0 && provider.blended !== null}
                modelContext={model.context_length}
              />
            ))}
          </View>
        )}
      </Section>

      {/* -------------------------------------------------- benchmarks -- */}
      {benchmarks.length > 0 ? (
        <Section gap={theme.spacing.sm}>
          <SectionHeader title="Benchmarks" />
          <FactCard items={benchmarks.map((row) => ({ label: row.label, value: row.value }))} />
          {benchmarkOverflow > 0 ? (
            <Text variant="caption" tone="tertiary">
              {benchmarkOverflow} further {benchmarkOverflow === 1 ? 'index is' : 'indices are'} not
              shown. The full set is on the model page at openrouter.ai.
            </Text>
          ) : null}
        </Section>
      ) : null}
    </Screen>
  );
}

/* ------------------------------------------------------------ fragments -- */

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
  cheapest,
  modelContext,
}: {
  provider: ProviderRow;
  rank: number;
  cheapest: boolean;
  modelContext: number;
}) {
  const theme = useTheme();

  const meta = [
    provider.latency !== null ? formatDuration(provider.latency) : null,
    provider.throughput !== null ? `${provider.throughput.toFixed(0)} tok/s` : null,
    provider.quantization,
  ].filter((part): part is string => part !== null);

  // An endpoint that accepts fewer tokens than the model advertises is a real
  // reason to route elsewhere, so it is called out rather than buried.
  const truncated =
    provider.contextLength !== null && modelContext > 0 && provider.contextLength < modelContext;

  return (
    <Surface level="base" padding={0} bordered>
      <View
        style={[styles.provider, { padding: theme.spacing.lg, gap: theme.spacing.sm }]}
        accessible
        accessibilityLabel={[
          `${rank + 1}. ${provider.name}`,
          provider.blended === null
            ? 'price not published'
            : `${formatMoney(provider.blended)} for 1M input and 1M output tokens`,
          provider.input === null ? null : `input ${formatMoney(provider.input)}`,
          provider.output === null ? null : `output ${formatMoney(provider.output)}`,
          provider.latency === null ? null : `latency ${formatDuration(provider.latency)}`,
          provider.uptime === null
            ? 'uptime not reported'
            : `uptime ${formatPercentValue(provider.uptime * 100)}% over ${provider.uptimeWindow}`,
          truncated && provider.contextLength !== null
            ? `context limited to ${formatTokens(provider.contextLength)} tokens`
            : null,
        ]
          .filter(Boolean)
          .join(', ')}
      >
        <View style={styles.providerHead}>
          <Avatar label={provider.name} size={32} />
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
              {provider.blended === null ? 'Not priced' : formatMoney(provider.blended)}
            </Text>
            <Text variant="micro" tone="tertiary" tabular>
              {provider.uptime === null
                ? 'uptime unknown'
                : `${formatPercentValue(provider.uptime * 100)}% up · ${provider.uptimeWindow}`}
            </Text>
          </View>
        </View>

        <View style={styles.chipWrap}>
          {cheapest ? <Chip label="Cheapest" tone="success" /> : null}
          {truncated && provider.contextLength !== null ? (
            <Chip label={`${formatTokens(provider.contextLength)} context`} tone="warning" />
          ) : null}
          {provider.implicitCaching ? <Chip label="Implicit caching" tone="info" /> : null}
          {provider.status ? (
            <Chip label={provider.status} tone={statusTone(provider.status)} />
          ) : null}
        </View>

        <Text variant="caption" tone="tertiary" tabular>
          {provider.input === null && provider.output === null
            ? 'This endpoint publishes no per-token price.'
            : `Input ${provider.input === null ? 'n/a' : formatMoney(provider.input)} · Output ${
                provider.output === null ? 'n/a' : formatMoney(provider.output)
              } · total above is both, per 1M`}
        </Text>
      </View>
    </Surface>
  );
}

const styles = StyleSheet.create({
  block: { paddingBottom: 8 },
  header: { gap: 10 },
  headerText: { gap: 2 },
  mono: { marginTop: 2 },
  chipRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  factRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 16,
  },
  factLabel: { flexShrink: 1 },
  factValue: { textAlign: 'right', flexShrink: 0, maxWidth: '55%' },
  paragraphTop: { marginTop: 6 },
  providerList: { gap: 8 },
  provider: {},
  providerHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  providerTitle: { flex: 1, minWidth: 0, gap: 2 },
  providerPrice: { alignItems: 'flex-end' },
});
