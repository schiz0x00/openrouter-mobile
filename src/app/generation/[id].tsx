/**
 * Generation detail — one request, in full.
 *
 * `GET /api/v1/generation?id=` returns 44 fields and 38 of them are *required
 * but nullable*. That is the whole design constraint of this screen: a null
 * latency is not "0 ms" and a null provider is not "OpenAI", so every field
 * that arrives null renders an explicit `Not reported` rather than a blank or
 * a zero, and the fields that arrive set are never rounded into a neighbour.
 *
 * Two figures in particular must never be conflated:
 *
 *   `total_cost`               what the user is charged
 *   `upstream_inference_cost`  what the provider billed OpenRouter
 *
 * They differ by OpenRouter's margin and by anything the provider discounts.
 * Putting them in one undifferentiated list is how a spend dashboard starts
 * lying, so the Cost section names each one and says which side of the
 * transaction it is on.
 *
 * The same discipline applies to tokens: `tokens_prompt` / `tokens_completion`
 * are OpenRouter's normalised accounting figures and are what you are billed
 * on, while `native_tokens_*` are the provider's own count. They legitimately
 * disagree, and the screen says so rather than picking one.
 *
 * The provider waterfall is the genuinely interesting part — `provider_responses`
 * is the full fallback/retry chain, and knowing that three providers were tried
 * before the fourth answered explains latency and cost that nothing else on
 * this screen accounts for. `provider_name` is an open enum (OpenRouter ships
 * `x-speakeasy-unknown-values: allow`), so it is rendered verbatim and never
 * switched over exhaustively.
 */

import * as Clipboard from 'expo-clipboard';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import {
  Button,
  Chip,
  Disclosure,
  EmptyState,
  FreshnessLine,
  PartialNotice,
  ErrorState,
  isOfflinePending,
  IconButton,
  InlineLink,
  MoneyDisplay,
  Screen,
  Section,
  SectionHeader,
  Skeleton,
  SkeletonPulse,
  Stat,
  Surface,
  Text,
  announce,
} from '../../components/ui';
import { Icon } from '../../components/ui/Icon';
import { useGeneration, useGenerationContent } from '../../hooks/queries';
import { useIsOnline } from '../../hooks/useTabWarm';
import { LOGS_URL } from '../../lib/api/capabilities';
import { rememberCopiedSecret } from '../../lib/storage/clipboardSecret';
import { ApiError, toApiError } from '../../lib/api/errors';
import type { Generation, GenerationContent } from '../../lib/api/schemas';
import { openExternal } from '../../lib/external';
import { formatLastUpdated, formatRelative, formatTimestamp } from '../../lib/format/dates';
import {
  formatDuration,
  formatInteger,
  formatMoney,
  formatRate,
  formatTokens,
} from '../../lib/format/numbers';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import { useCan } from '../../state/credential';

/* ------------------------------------------------------------ placeholders -- */

/**
 * The one string that means "OpenRouter did not report this". Used wherever a
 * null could otherwise be misread as a real zero, a real empty string, or a
 * bug in the app.
 */
const NOT_REPORTED = 'Not reported';

/** Same idea, for the stored-content surface, where nothing was recorded. */
const NOT_RECORDED = 'Not recorded';

/** Real public OpenRouter pages, opened when the API cannot answer something. */
const DOCS_URL = 'https://openrouter.ai/docs/api-reference/generation/get-generation';

function text(value: string | null | undefined, fallback = NOT_REPORTED): string {
  if (value === null || value === undefined) return fallback;
  const trimmed = value.trim();
  return trimmed.length === 0 ? fallback : trimmed;
}

function num(
  value: number | null | undefined,
  format: (n: number) => string,
  fallback = NOT_REPORTED
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback;
  return format(value);
}

/** Money, with a named fallback so a nulled cost never reads as `$0.00`. */
function money(value: number | null | undefined, fallback = NOT_REPORTED): string {
  return num(value, (n) => formatMoney(n), fallback);
}

/** Never truncate silently: say so, and say how much was dropped. */
function truncate(value: string, limit = 1200): { text: string; clipped: boolean; total: number } {
  if (value.length <= limit) return { text: value, clipped: false, total: value.length };
  return { text: value.slice(0, limit), clipped: true, total: value.length };
}

/* ------------------------------------------------------------- primitives -- */

/**
 * A label/value pair. `unavailable` renders the value in the tertiary tone so
 * `Not reported` reads as an absence rather than as a figure.
 *
 * Display-only by design: this screen has no editable input, so the shared
 * `TextField` (an entry control) does not apply — the pair composes from
 * `Text` directly, with `mono` values taking the mono type token's family.
 */
function Field({
  label,
  value,
  unavailable = false,
  tone = 'primary',
  mono = false,
  note,
}: {
  label: string;
  value: string;
  unavailable?: boolean;
  tone?: 'primary' | 'secondary' | 'accent' | 'success' | 'warning' | 'danger';
  mono?: boolean;
  note?: string;
}) {
  return (
    <View
      style={styles.field}
      accessible
      accessibilityLabel={`${label}: ${value}${note ? `. ${note}` : ''}`}
    >
      <Text variant="callout" tone="secondary" style={styles.fieldLabel}>
        {label}
      </Text>
      <View style={styles.fieldValueWrap}>
        <Text
          variant={mono ? 'mono' : 'callout'}
          tone={unavailable ? 'tertiary' : tone}
          tabular={!mono}
          style={styles.fieldValue}
        >
          {value}
        </Text>
        {note ? (
          // Uncapped: the note is the explanation for the figure it sits
          // under, and a two-line cap truncated most of them mid-sentence
          // at phone widths with no expansion path for sighted readers —
          // the accessibility label alone carried the full text, which
          // sighted users never see. The note wraps in full.
          <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
            {note}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** Label above, value below — for long values that must wrap (ids, agents). */
function StackedField({
  label,
  value,
  unavailable = false,
  note,
}: {
  label: string;
  value: string;
  unavailable?: boolean;
  note?: string;
}) {
  return (
    <View style={styles.stacked} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text variant="overline" tone="tertiary">
        {label}
      </Text>
      <Text
        variant="mono"
        tone={unavailable ? 'tertiary' : 'secondary'}
        selectable
        style={{ marginTop: 4 }}
      >
        {value}
      </Text>
      {note ? (
        <Text variant="caption" tone="tertiary" style={{ marginTop: 3 }}>
          {note}
        </Text>
      ) : null}
    </View>
  );
}

function Divider() {
  const theme = useTheme();
  return <View style={{ height: theme.hairline, backgroundColor: theme.colors.separator }} />;
}

/** A calm, non-error note. Never styled like a failure. */
function Note({
  title,
  body,
  tone = 'neutral',
}: {
  title?: string;
  body: string;
  tone?: 'neutral' | 'warning';
}) {
  const theme = useTheme();
  return (
    <Surface level="sunken" padding={theme.spacing.lg} bordered={false}>
      {title ? (
        <Text variant="bodyStrong" tone={tone === 'warning' ? 'warning' : 'primary'}>
          {title}
        </Text>
      ) : null}
      <Text variant="callout" tone="secondary" style={{ marginTop: title ? theme.spacing.xs : 0 }}>
        {body}
      </Text>
    </Surface>
  );
}

/** A monospace block for stored content, selectable and length-honest. */
function ContentBlock({
  label,
  body,
  limit = 1600,
  total: totalOverride,
}: {
  label: string;
  body: string;
  limit?: number;
  /** Honest length of the unabridged value when `body` is a bounded rendering. */
  total?: number;
}) {
  const theme = useTheme();
  const truncated = truncate(body, limit);
  const shown = truncated.text;
  const total = totalOverride ?? truncated.total;
  const clipped = truncated.clipped || total > body.length;
  return (
    <View style={styles.block}>
      <Text variant="overline" tone="tertiary">
        {label}
        <Text variant="overline" tone="tertiary">
          {`  ${total.toLocaleString('en-US')} characters`}
        </Text>
      </Text>
      <Surface level="sunken" padding={theme.spacing.md} style={{ marginTop: theme.spacing.xs }}>
        <Text variant="mono" selectable>
          {shown}
        </Text>
        {clipped ? (
          <View style={{ marginTop: theme.spacing.sm, gap: theme.spacing.xs }}>
            <Text variant="caption" tone="warning">
              {`Showing the first ${limit.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} characters. Select and copy the rest from the OpenRouter logs page.`}
            </Text>
            <InlineLink
              role="link"
              label="Open the OpenRouter logs page"
              onPress={() => openExternal(LOGS_URL)}
            />
          </View>
        ) : null}
      </Surface>
    </View>
  );
}

/* --------------------------------------------------------------- waterfall -- */

type Attempt = NonNullable<Generation['provider_responses']>[number];

/** `status` is a required-but-nullable numeric, so it is nullable here too. */
function isSuccess(status: number | null | undefined): boolean {
  return typeof status === 'number' && status >= 200 && status < 300;
}

function statusLabel(status: number | null | undefined): string {
  return status === null || status === undefined ? 'no status' : String(status);
}

function statusTone(
  status: number | null | undefined
): 'success' | 'warning' | 'danger' | 'neutral' {
  if (isSuccess(status)) return 'success';
  if (status === 408 || status === 429) return 'warning';
  if (status !== null && status !== undefined && status >= 400) return 'danger';
  return 'neutral';
}

function AttemptRow({ attempt, index, total }: { attempt: Attempt; index: number; total: number }) {
  const theme = useTheme();
  const position = `${index + 1} of ${total}`;
  const provider = text(attempt.provider_name, 'Unnamed provider');
  const model = text(attempt.model_permaslug, 'Model not reported');
  const latency = num(attempt.latency, (n) => formatDuration(n), 'Latency not reported');
  const ok = isSuccess(attempt.status);

  const details = [
    `attempt ${position}`,
    provider,
    `status ${statusLabel(attempt.status)}`,
    latency,
    model,
    attempt.endpoint_id ? `endpoint ${attempt.endpoint_id}` : null,
    attempt.is_byok ? 'your own key' : null,
    attempt.routed_service_tier ? `${attempt.routed_service_tier} tier` : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <View
      style={[
        styles.attempt,
        {
          // A failed attempt is a sunken well so the chain reads as a funnel;
          // the success is the one that sits on the page surface.
          borderColor: ok ? theme.colors.borderStrong : theme.colors.border,
          backgroundColor: ok ? 'transparent' : theme.colors.surfaceSunken,
        },
      ]}
      accessible
      accessibilityLabel={details}
    >
      <View style={styles.attemptHead}>
        <View style={styles.attemptIndex}>
          <Text variant="captionStrong" tone="tertiary" tabular>
            {String(index + 1).padStart(2, '0')}
          </Text>
        </View>
        <Text variant="bodyStrong" style={styles.attemptProvider} numberOfLines={2}>
          {provider}
        </Text>
        <Chip label={statusLabel(attempt.status)} tone={statusTone(attempt.status)} />
      </View>

      <View style={styles.attemptMeta}>
        <Text variant="caption" tone="tertiary" tabular style={styles.attemptMetaCell}>
          {latency}
        </Text>
        <Text variant="caption" tone="tertiary" numberOfLines={1} style={styles.attemptModel}>
          {model}
        </Text>
      </View>

      {attempt.endpoint_id || attempt.is_byok || attempt.routed_service_tier ? (
        <View style={styles.attemptTags}>
          {attempt.endpoint_id ? <Chip label={attempt.endpoint_id} /> : null}
          {attempt.is_byok ? <Chip label="BYOK" tone="info" /> : null}
          {attempt.routed_service_tier ? (
            <Chip label={`${attempt.routed_service_tier} tier`} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/* ---------------------------------------------------------------- content -- */

type ResolvedInput =
  | { kind: 'prompt'; body: string }
  | { kind: 'messages'; items: unknown[] }
  | { kind: 'other'; body: string; total: number };

/**
 * `input` is a union of `{ prompt }` and `{ messages }` and both are
 * `looseObject`s, so the discriminator is a runtime feature-detection, never a
 * cast. An unrecognised shape is rendered as JSON rather than being dropped —
 * on a debugging surface an unrendered field is a lie about what came back.
 */
function resolveInput(input: GenerationContent['input']): ResolvedInput | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object') {
    const bounded = boundedJson(input);
    return { kind: 'other', body: bounded.text, total: bounded.total };
  }

  const record = input as Record<string, unknown>;

  if (typeof record.prompt === 'string') {
    return { kind: 'prompt', body: record.prompt };
  }
  if (Array.isArray(record.messages)) {
    return { kind: 'messages', items: record.messages };
  }
  const bounded = boundedJson(record);
  return { kind: 'other', body: bounded.text, total: bounded.total };
}

/**
 * Bounded JSON rendering for stored content. A message part can carry base64
 * image/audio data (hundreds of KB to MBs); `JSON.stringify` of the whole
 * value before truncating to 900 chars would serialize all of it on the JS
 * thread for every mounted message. This walker truncates individual long
 * strings to a length-naming placeholder, caps depth, and stops appending
 * past a few KB of output — while still walking the whole structure so the
 * returned `total` is the honest unabridged length (escape-aware counting:
 * quotes, backslashes and control characters count two, as JSON emits them).
 */
const BOUNDED_JSON_MAX_OUTPUT = 4096;
const BOUNDED_JSON_STRING_KEEP = 200;
const BOUNDED_JSON_MAX_DEPTH = 8;

function escapedLength(s: string): number {
  let n = 2; // surrounding quotes
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    n += ch === '"' || ch === '\\' || ch < ' ' ? 2 : 1;
  }
  return n;
}

function boundedJson(value: unknown): { text: string; total: number } {
  let out = '';
  let total = 0;
  const append = (s: string) => {
    total += s.length;
    if (out.length >= BOUNDED_JSON_MAX_OUTPUT) return;
    out += s.slice(0, BOUNDED_JSON_MAX_OUTPUT - out.length);
  };
  const ancestors = new Set<unknown>();
  const walk = (v: unknown, depth: number, indent: string): void => {
    if (v === null) return append('null');
    if (typeof v === 'string') {
      if (v.length > BOUNDED_JSON_STRING_KEEP) {
        const placeholder = JSON.stringify(
          `${v.slice(0, BOUNDED_JSON_STRING_KEEP)}…[${v.length} chars]`
        );
        append(placeholder);
        total += escapedLength(v) - placeholder.length;
        return;
      }
      append(JSON.stringify(v));
      return;
    }
    if (typeof v === 'number' || typeof v === 'boolean') return append(String(v));
    if (typeof v !== 'object') return append(JSON.stringify(String(v)) ?? 'null');
    if (depth >= BOUNDED_JSON_MAX_DEPTH || ancestors.has(v)) {
      return append(ancestors.has(v) ? '"[Circular]"' : '"…"');
    }
    ancestors.add(v);
    try {
      const childIndent = indent + '  ';
      if (Array.isArray(v)) {
        if (v.length === 0) return append('[]');
        append('[\n');
        v.forEach((item, i) => {
          append(childIndent);
          walk(item, depth + 1, childIndent);
          append(i < v.length - 1 ? ',\n' : '\n');
        });
        append(indent + ']');
        return;
      }
      const entries = Object.entries(v as Record<string, unknown>);
      if (entries.length === 0) return append('{}');
      append('{\n');
      entries.forEach(([key, val], i) => {
        append(childIndent);
        append(`${JSON.stringify(key)}: `);
        walk(val, depth + 1, childIndent);
        append(i < entries.length - 1 ? ',\n' : '\n');
      });
      append(indent + '}');
    } finally {
      ancestors.delete(v);
    }
  };
  walk(value, 0, '');
  return { text: out, total };
}

/** One message from a `messages[]` array. Shape is detected, never assumed. */
const MessageItem = memo(function MessageItem({
  index,
  message,
}: {
  index: number;
  message: unknown;
}) {
  const theme = useTheme();
  const record =
    message !== null && typeof message === 'object' ? (message as Record<string, unknown>) : null;
  const role = record && typeof record.role === 'string' ? record.role : null;
  const content = record ? record.content : message;
  const bounded = useMemo(
    () =>
      typeof content === 'string' ? { text: content, total: content.length } : boundedJson(content),
    [content]
  );
  const truncated = truncate(bounded.text, 900);
  const shown = truncated.text;
  const total = bounded.total;
  const clipped = truncated.clipped || total > bounded.text.length;

  return (
    <View style={[styles.message, { borderColor: theme.colors.border }]}>
      <View style={styles.messageHead}>
        <Text variant="overline" tone="tertiary">
          {role ? `Message ${index + 1} · ${role}` : `Message ${index + 1}`}
        </Text>
        <Text variant="caption" tone="tertiary" tabular>
          {`${total.toLocaleString('en-US')} chars`}
        </Text>
      </View>
      <Text variant="mono" selectable style={{ marginTop: 4 }}>
        {shown}
      </Text>
      {clipped ? (
        <Text variant="caption" tone="warning" style={{ marginTop: theme.spacing.xs }}>
          {`Clipped for display (${total.toLocaleString('en-US')} characters total).`}
        </Text>
      ) : null}
    </View>
  );
});

/**
 * How many messages are mounted at once.
 *
 * `messages[]` is the one unbounded array this app renders. A long agent
 * conversation can carry hundreds of turns, and each one mounts a card holding
 * up to 900 characters of monospace — inside a `ScrollView`, which does not
 * window. That is hundreds of native views and hundreds of kilobytes of text
 * mounted simultaneously, and it is where the scroll jank and the memory spike
 * on this screen both come from.
 *
 * Clipping to a fixed count is the same trade `ContentBlock` already makes
 * above it at the character level, and the total is stated rather than implied,
 * so the reader knows the list is a window. The remainder is on the OpenRouter
 * logs page for this request, which the disclosure names.
 */
const MESSAGE_LIMIT = 40;

function MessageList({ items }: { items: readonly unknown[] }) {
  const theme = useTheme();
  const shown = items.length > MESSAGE_LIMIT ? items.slice(0, MESSAGE_LIMIT) : items;
  const hidden = items.length - shown.length;

  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text variant="overline" tone="tertiary">
        {`Messages · ${items.length.toLocaleString('en-US')}`}
      </Text>
      {shown.map((message, i) => (
        <MessageItem key={i} index={i} message={message} />
      ))}
      {hidden > 0 ? (
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" tone="warning">
            {`Showing the first ${MESSAGE_LIMIT.toLocaleString('en-US')} of ${items.length.toLocaleString('en-US')} messages. The rest are on the OpenRouter logs page for this request.`}
          </Text>
          <InlineLink
            role="link"
            label="Open the OpenRouter logs page"
            onPress={() => openExternal(LOGS_URL)}
          />
        </View>
      ) : null}
    </View>
  );
}

/* ----------------------------------------------------------------- loading -- */

function RequestSkeleton() {
  const theme = useTheme();
  return (
    <SkeletonPulse>
      <Section gap={theme.spacing.xl}>
        <Surface level="base" padding={theme.spacing.lg}>
          <Skeleton width="60%" height={22} />
          <View style={styles.skeletonChips}>
            <Skeleton width={78} height={22} radius={theme.radius.pill} />
            <Skeleton width={64} height={22} radius={theme.radius.pill} />
          </View>
          <Skeleton width="42%" height={40} style={{ marginTop: theme.spacing.xl }} />
          <Skeleton width="55%" height={12} style={{ marginTop: theme.spacing.md }} />
        </Surface>
        {[0, 1, 2, 3].map((i) => (
          <View key={i} style={{ gap: theme.spacing.md }}>
            <Skeleton width={96} height={11} />
            <Surface level="base" padding={theme.spacing.lg}>
              {[0, 1, 2].map((j) => (
                <View key={j} style={{ marginTop: j === 0 ? 0 : theme.spacing.md }}>
                  <Skeleton width="100%" height={15} />
                </View>
              ))}
            </Surface>
          </View>
        ))}
      </Section>
    </SkeletonPulse>
  );
}

/* ------------------------------------------------------------------- error -- */

function GenerationErrorCard({
  error,
  onRetry,
  busy = false,
}: {
  error: ApiError;
  onRetry: () => void;
  busy?: boolean;
}) {
  const router = useRouter();

  if (error.kind === 'not_found') {
    return (
      <EmptyState
        title="That request is not visible to this key"
        body="OpenRouter returned nothing for this id. A generation is only readable by the key that made it — switching keys, or reading one made by a key you no longer hold, will not resolve it."
        action={
          <Button
            label="Open your logs on openrouter.ai"
            variant="secondary"
            onPress={() => openExternal(LOGS_URL)}
          />
        }
      />
    );
  }

  if (error.kind === 'unauthorized') {
    return (
      <EmptyState
        title="This key cannot read the request"
        body="OpenRouter rejected the credential for this generation. Reconnect the account and try again."
        action={
          <Button
            label="Reconnect account"
            variant="primary"
            onPress={() => router.push('/connect')}
          />
        }
      />
    );
  }

  if (error.kind === 'forbidden') {
    // A 403 on `GET /generation` that is not about the credential class. The
    // shared `forbidden_management_key` remedy ("create a Management key")
    // would be false here — a regular inference key *can* read a generation,
    // just not one another key made.
    return (
      <EmptyState
        title="This key cannot see this request"
        body="OpenRouter returns a generation to the key that made it. If the request was made with a different key — or by a key you no longer hold — this one will not resolve it, and switching to a Management key will not help either."
        action={
          <Button
            label="Open your logs on openrouter.ai"
            variant="secondary"
            onPress={() => openExternal(LOGS_URL)}
          />
        }
      />
    );
  }

  return <ErrorState error={error} onRetry={onRetry} busy={busy} />;
}

/* ------------------------------------------------------------------ screen -- */

export default function GenerationDetailScreen() {
  const router = useRouter();

  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const rawId = Array.isArray(params.id) ? params.id[0] : params.id;
  const id = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null;

  const allowed = useCan('generation.detail');
  const online = useIsOnline();
  const query = useGeneration(allowed ? id : null);
  const generation = query.data ?? null;

  // Stored content is lifted to the screen (keyed by the route id, enabled
  // once the generation itself exists) so the header can state the verdict
  // up front and pull-to-refresh can fan out to both queries — the gesture
  // used to refetch only the generation record while the content spinner
  // had already dismissed.
  const contentQuery = useGenerationContent(generation ? generation.id : null);

  const [copied, setCopied] = useState(false);
  const [idCopied, setIdCopied] = useState(false);
  // The buttons revert themselves after a beat so the confirmation does not
  // stick. The timers have to be owned and torn down: leaving them bare
  // meant a screen dismissed inside those 2.2s kept the callbacks alive
  // until they fired at a component that is no longer mounted.
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      if (idCopiedTimer.current) clearTimeout(idCopiedTimer.current);
    },
    []
  );

  // Success state, haptics and announcement only after the clipboard write
  // actually resolves: a refused write must not announce a copy that never
  // happened (the CopyableText pattern on the model screen).
  const onCopy = useCallback(() => {
    if (!generation) return;
    const summary = buildDebugSummary(generation);
    void Clipboard.setStringAsync(summary)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        rememberCopiedSecret(summary);
        setCopied(true);
        void haptics.success();
        announce('Debug summary copied — the clipboard clears automatically in about a minute');
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        copiedTimer.current = setTimeout(() => setCopied(false), 2200);
      })
      .catch(() => {
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        setCopied(false);
        announce('Copy failed — the clipboard refused the copy');
      });
  }, [generation]);

  const onCopyId = useCallback(() => {
    if (!generation) return;
    void Clipboard.setStringAsync(generation.id)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        rememberCopiedSecret(generation.id);
        setIdCopied(true);
        announce('Generation ID copied — the clipboard clears automatically in about a minute');
        if (idCopiedTimer.current) clearTimeout(idCopiedTimer.current);
        idCopiedTimer.current = setTimeout(() => setIdCopied(false), 2200);
      })
      .catch(() => {
        if (idCopiedTimer.current) clearTimeout(idCopiedTimer.current);
        setIdCopied(false);
        announce('Copy failed — the clipboard refused the copy');
      });
  }, [generation]);

  const title = generation?.model ?? 'Request';

  if (!allowed) {
    return (
      <Screen testID="generation-detail">
        <Stack.Screen options={{ title }} />
        <EmptyState
          title="Connect an account to read a request"
          body="Generation details are per-request data and OpenRouter only returns them to the key that made the request. Connect a key to continue."
          action={<Button label="Connect account" onPress={() => router.push('/connect')} />}
        />
      </Screen>
    );
  }

  if (!id) {
    return (
      <Screen testID="generation-detail">
        <Stack.Screen options={{ title }} />
        <EmptyState
          title="No request id"
          body="This screen reads a single request by its gen-… id. OpenRouter's public API has no endpoint that lists requests, so the id has to come from the response of the call that made it, or from the id in the generation URL."
          action={
            <Button
              label="Read the generation docs"
              variant="secondary"
              onPress={() => openExternal(DOCS_URL)}
            />
          }
        />
      </Screen>
    );
  }

  return (
    <Screen
      testID="generation-detail"
      onRefresh={() => {
        // One gesture, both queries: the generation record and its stored
        // content settle independently, so refreshing only the record left
        // stale content under a dismissed spinner.
        void Promise.allSettled([query.refetch(), ...(generation ? [contentQuery.refetch()] : [])]);
      }}
      // Either query drives the spinner while a generation is on screen.
      // The content term is gated on `!isPending` so its first-load skeleton
      // does not also show the refresh line beside it.
      refreshing={
        (query.isFetching && !query.isPending) ||
        (generation !== null && contentQuery.isFetching && !contentQuery.isPending)
      }
    >
      <Stack.Screen options={{ title }} />

      {isOfflinePending(query.isPending, query.fetchStatus, online) ? (
        <GenerationErrorCard
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={() => void query.refetch()}
          busy={query.isFetching}
        />
      ) : query.isPending ? (
        <RequestSkeleton />
      ) : null}

      {query.isError && generation === null ? (
        <GenerationErrorCard
          error={toApiError(query.error)}
          onRetry={() => void query.refetch()}
          busy={query.isFetching}
        />
      ) : null}

      {query.isError && generation !== null ? (
        <FreshnessLine
          state={{
            kind: toApiError(query.error).kind === 'offline' ? 'offline' : 'refreshFailed',
            updatedAt: query.dataUpdatedAt,
          }}
        />
      ) : null}

      {generation ? (
        <GenerationBody
          generation={generation}
          content={contentQuery}
          onCopy={onCopy}
          copied={copied}
          onCopyId={onCopyId}
          idCopied={idCopied}
          fetchedAt={query.dataUpdatedAt || null}
        />
      ) : null}
    </Screen>
  );
}

/* ------------------------------------------------------------------- body -- */

/**
 * The one-line verdict hoisted into the header card, derived from the same
 * content query the sections below render from — so the header states the
 * decisive fact ("why is there no content?" / "how did this fail?") before
 * the user scrolls a single section to find it.
 *
 * Priority is failure first: a recorded error outranks the not-logged
 * explanation, which outranks an empty payload. A still-pending content
 * query yields no verdict at all — claiming "not logged" before the answer
 * arrives would be a guess dressed as a fact. A stored completion needs no
 * verdict line; the content itself is the good news.
 */
function headerVerdict(
  content: ReturnType<typeof useGenerationContent>,
  offlinePending = false
): { text: string; tone: 'warning' | 'secondary'; icon: 'warning' | 'info' } | null {
  if (offlinePending) {
    return { text: 'Content unread — you are offline', tone: 'warning', icon: 'warning' };
  }
  const error = content.data?.error;
  if (error) {
    const attempts = (error.previous_errors?.length ?? 0) + 1;
    return {
      text: `Failed after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} — see error`,
      tone: 'warning',
      icon: 'warning',
    };
  }

  if (content.isError && isContentUnavailable(toApiError(content.error))) {
    return {
      text: 'Content not logged — I/O logging was off',
      tone: 'secondary',
      icon: 'info',
    };
  }

  const nothingStored =
    !content.isPending &&
    !content.isError &&
    content.data !== undefined &&
    content.data.input === null &&
    content.data.output === null &&
    (content.data.error === null || content.data.error === undefined);
  if (nothingStored) {
    return { text: 'No content stored for this request', tone: 'secondary', icon: 'info' };
  }

  return null;
}

function GenerationBody({
  generation: g,
  content,
  onCopy,
  copied,
  onCopyId,
  idCopied,
  fetchedAt,
}: {
  generation: Generation;
  content: ReturnType<typeof useGenerationContent>;
  onCopy: () => void;
  copied: boolean;
  onCopyId: () => void;
  idCopied: boolean;
  fetchedAt: number | null;
}) {
  const theme = useTheme();
  const online = useIsOnline();

  const createdMs = g.created_at ? new Date(g.created_at).getTime() : null;
  const validCreated = createdMs !== null && Number.isFinite(createdMs) ? createdMs : null;
  const verdict = headerVerdict(
    content,
    isOfflinePending(content.isPending, content.fetchStatus, online)
  );

  return (
    <Section gap={theme.spacing.xl}>
      {/* 1 — header: identity, verdict, cost, and both copy actions. The
          export actions used to sit after eight sections at the very
          bottom; they are the screen's exit actions, so they live here. */}
      <Surface level="base" padding={theme.spacing.lg}>
        <Text variant="overline" tone="tertiary">
          Model
        </Text>
        {/*
         * The overline's value, demoted to a selectable mono line (not a
         * heading): the stack title carries the model name as the screen's
         * one heading, and this line keeps the card self-identifying in
         * screenshots/crops where the nav bar is not visible.
         */}
        <Text
          variant="mono"
          tone="primary"
          selectable
          numberOfLines={2}
          style={{ marginTop: theme.spacing.xs }}
        >
          {text(g.model, 'Model not reported')}
        </Text>

        <View style={styles.chips}>
          <Chip label={text(g.provider_name, 'No provider')} tone="accent" />
          {g.is_byok ? <Chip label="BYOK" tone="info" /> : null}
          {g.streamed ? <Chip label="Streamed" /> : null}
          {g.cancelled ? <Chip label="Cancelled" tone="warning" /> : null}
          {g.service_tier ? <Chip label={g.service_tier} /> : null}
          {g.router ? <Chip label={`Router: ${g.router}`} /> : null}
        </View>

        <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
          {[
            formatTimestamp(g.created_at),
            validCreated ? formatRelative(validCreated) : null,
            formatLastUpdated(fetchedAt),
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>

        {verdict ? (
          <View style={[styles.verdictRow, { marginTop: theme.spacing.md, gap: theme.spacing.xs }]}>
            <Icon name={verdict.icon} size={16} tone={verdict.tone} />
            <Text variant="captionStrong" tone={verdict.tone} style={styles.verdictText}>
              {verdict.text}
            </Text>
          </View>
        ) : null}

        <View style={{ marginTop: verdict ? theme.spacing.lg : theme.spacing.xl }}>
          <MoneyDisplay amount={g.total_cost} caption="Charged to your account · USD" />
        </View>

        <Divider />
        <View style={[styles.idRow, { marginTop: theme.spacing.md, gap: theme.spacing.sm }]}>
          <Text
            variant="mono"
            tone="secondary"
            selectable
            numberOfLines={2}
            style={styles.generationId}
          >
            {g.id}
          </Text>
          <IconButton
            label={`Copy generation ID ${g.id}`}
            testID="copy-generation-id"
            onPress={onCopyId}
            accessibilityHint="Copies the generation ID. The clipboard clears automatically in about a minute."
          >
            <Icon
              name={idCopied ? 'check' : 'copy'}
              size={20}
              tone={idCopied ? 'success' : 'secondary'}
            />
          </IconButton>
        </View>

        <View style={{ marginTop: theme.spacing.md }}>
          <Button
            label={copied ? 'Debug summary copied' : 'Copy debug summary'}
            variant={copied ? 'secondary' : 'primary'}
            onPress={onCopy}
            testID="copy-debug-summary"
            accessibilityHint="Copies every reported field of this request as plain text. The clipboard clears automatically in about a minute."
          />
        </View>
      </Surface>

      {/* 2 — the failure itself, when the generation failed. It used to
          render last, after the stored-content section it explains. */}
      {content.data?.error ? <GenerationErrorSection content={content.data} /> : null}

      {/* 3 — stored content (or why there is none) */}
      <ContentSection query={content} />

      {/* 4 — provider waterfall */}
      <WaterfallSection g={g} />

      {/* 5 — cost */}
      <CostSection g={g} />

      {/* 6 — tokens */}
      <TokenSection g={g} />

      {/* 7 — performance */}
      <PerformanceSection g={g} />

      {/* 8 + identifiers + tools */}
      <RoutingSection g={g} />
    </Section>
  );
}

/* ------------------------------------------------------------------- cost -- */

function CostSection({ g }: { g: Generation }) {
  const theme = useTheme();

  // A side that `/generation` did not report is unavailable, not zero: two
  // absent values "agree" trivially, which would assert a coincidence.
  const cost = g.total_cost;
  const accountUsage = g.usage;
  const costAndUsageAgree =
    cost !== null && accountUsage !== null && Math.abs(cost - accountUsage) < 1e-12;
  const upstream = g.upstream_inference_cost;
  const hasUpstream = upstream !== null && upstream !== undefined;
  const spread = hasUpstream && upstream > 0 && cost !== null ? cost - upstream : null;

  return (
    <View>
      <SectionHeader title="Cost" />
      <Surface level="base" padding={theme.spacing.lg}>
        <Field
          label="Charged to you"
          value={money(g.total_cost)}
          note="total_cost — the figure on your OpenRouter invoice"
        />
        <Field
          label="Accounted usage"
          value={money(g.usage)}
          note={
            costAndUsageAgree
              ? 'usage — documented as equal to total_cost, and it is here'
              : 'usage — differs from total_cost on this request'
          }
          tone={costAndUsageAgree ? 'primary' : 'warning'}
        />

        <View style={{ height: theme.spacing.md }} />
        <Divider />
        <View style={{ height: theme.spacing.md }} />

        {/* The short reading stays visible (capped at two lines); the full
            explanation sits behind the disclosure rather than spending the
            fold on prose. Field names are plain text here — a caption is
            not markdown, and literal backticks read as a rendering bug. */}
        <Text
          variant="caption"
          tone={costAndUsageAgree ? 'tertiary' : 'warning'}
          numberOfLines={2}
          style={styles.explain}
        >
          {costAndUsageAgree
            ? 'Usage and total_cost match on this request.'
            : 'Usage differs from total_cost here — the charged cost is the first figure above.'}
        </Text>
        <Disclosure title="Why these two figures can differ">
          <Text variant="caption" tone="secondary" style={styles.explain}>
            {costAndUsageAgree
              ? 'The two figures above are the same number: OpenRouter documents usage and total_cost as equal, and on this request they are.'
              : 'OpenRouter documents usage and total_cost as equal, but they differ here. The cost charged is the one above them — usage is shown as reported, not corrected.'}
          </Text>
        </Disclosure>

        <Field
          label="Upstream provider cost"
          value={upstream === null || upstream === undefined ? NOT_REPORTED : money(upstream)}
          unavailable={upstream === null || upstream === undefined}
          note="upstream_inference_cost — what the provider billed OpenRouter. Not charged to you."
        />

        {spread !== null ? (
          <Field
            label="Difference"
            value={formatMoney(Math.abs(spread))}
            note={
              spread >= 0
                ? 'You paid this much more than the provider charged OpenRouter — OpenRouter margin, before any cache discount.'
                : 'You paid this much less than the provider charged OpenRouter.'
            }
          />
        ) : null}

        {g.cache_discount === null || g.cache_discount === undefined ? (
          <Field
            label="Cache discount"
            value={NOT_REPORTED}
            unavailable
            note="cache_discount is only sent when prompt caching applied to this request."
          />
        ) : g.cache_discount === 0 ? (
          <Field
            label="Cache discount"
            value={formatMoney(0)}
            note="No cache discount applied — this request was not served from a provider cache."
          />
        ) : (
          <Field
            label="Cache discount"
            value={money(g.cache_discount)}
            note="Amount discounted for cached prompt tokens — already reflected in the cost above."
          />
        )}
      </Surface>
    </View>
  );
}

/* ----------------------------------------------------------------- tokens -- */

function TokenSection({ g }: { g: Generation }) {
  const theme = useTheme();

  const hasOpenRouterPrompt = g.tokens_prompt !== null && g.tokens_prompt !== undefined;
  const hasOpenRouterCompletion = g.tokens_completion !== null && g.tokens_completion !== undefined;
  const openRouterTotal =
    hasOpenRouterPrompt && hasOpenRouterCompletion
      ? (g.tokens_prompt ?? 0) + (g.tokens_completion ?? 0)
      : null;

  const hasNativePrompt = g.native_tokens_prompt !== null && g.native_tokens_prompt !== undefined;
  const hasNativeCompletion =
    g.native_tokens_completion !== null && g.native_tokens_completion !== undefined;
  const nativeTotal =
    hasNativePrompt && hasNativeCompletion
      ? (g.native_tokens_prompt ?? 0) + (g.native_tokens_completion ?? 0)
      : null;

  const nativeExtras: { label: string; value: number | null | undefined; note: string }[] = [
    {
      label: 'Native reasoning tokens',
      value: g.native_tokens_reasoning,
      note: 'Subset of the provider’s native completion count.',
    },
    {
      label: 'Native cached tokens',
      value: g.native_tokens_cached,
      note: 'Prompt tokens the provider served from its own cache.',
    },
    {
      label: 'Native image tokens',
      value: g.native_tokens_completion_images,
      note: 'Image tokens in the provider’s completion count.',
    },
  ];
  const presentExtras = nativeExtras.filter((e) => e.value !== null && e.value !== undefined);

  return (
    <View>
      <SectionHeader title="Tokens" />
      <Surface level="base" padding={theme.spacing.lg}>
        <Text variant="overline" tone="tertiary">
          OpenRouter accounted
        </Text>
        <Text variant="caption" tone="tertiary" style={styles.explain}>
          The normalised counts OpenRouter bills on.
        </Text>

        <View style={styles.tokenStats}>
          <Stat
            label="Prompt"
            value={num(g.tokens_prompt, (n) => formatTokens(n, false))}
            detail="tokens"
            style={styles.tokenStat}
          />
          <Stat
            label="Completion"
            value={num(g.tokens_completion, (n) => formatTokens(n, false))}
            detail="tokens"
            style={styles.tokenStat}
          />
          <Stat
            label="Total"
            value={openRouterTotal === null ? NOT_REPORTED : formatTokens(openRouterTotal, false)}
            detail="tokens"
            style={styles.tokenStat}
          />
        </View>

        {openRouterTotal === null ? (
          <Text variant="caption" tone="warning" style={{ marginTop: theme.spacing.sm }}>
            A total is only shown when both counts were reported — it is not derived from a partial
            pair.
          </Text>
        ) : null}

        <View style={{ height: theme.spacing.lg }} />
        <Divider />
        <View style={{ height: theme.spacing.lg }} />

        <Text variant="overline" tone="tertiary">
          Native provider count
        </Text>

        {hasNativePrompt || hasNativeCompletion ? (
          <View style={styles.tokenStats}>
            <Stat
              label="Prompt"
              value={num(g.native_tokens_prompt, (n) => formatTokens(n, false))}
              detail="tokens"
              style={styles.tokenStat}
            />
            <Stat
              label="Completion"
              value={num(g.native_tokens_completion, (n) => formatTokens(n, false))}
              detail="tokens"
              style={styles.tokenStat}
            />
            <Stat
              label="Total"
              value={nativeTotal === null ? NOT_REPORTED : formatTokens(nativeTotal, false)}
              detail="tokens"
              style={styles.tokenStat}
            />
          </View>
        ) : (
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xs }}>
            {NOT_REPORTED} — this provider sent no native token counts.
          </Text>
        )}

        {presentExtras.length > 0 ? (
          <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.md }}>
            {presentExtras.map((extra) => (
              <Field
                key={extra.label}
                label={extra.label}
                value={num(extra.value, (n) => formatTokens(n, false))}
                note={extra.note}
              />
            ))}
          </View>
        ) : (
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
            No reasoning, cached, or image token breakdown was sent for this request.
          </Text>
        )}

        <Text
          variant="caption"
          tone="tertiary"
          numberOfLines={2}
          style={{ marginTop: theme.spacing.lg }}
        >
          OpenRouter counts tokens for billing; the provider counts natively — the two can differ.
        </Text>
        <Disclosure title="Why the two counts can disagree">
          <Text variant="caption" tone="secondary">
            OpenRouter normalises the counts for billing; the provider counts natively. The two
            disagree whenever a provider merges, truncates, or adds tokens of its own — the
            accounted figure above is the one you are charged on.
          </Text>
        </Disclosure>
      </Surface>
    </View>
  );
}

/* ------------------------------------------------------------ performance -- */

function PerformanceSection({ g }: { g: Generation }) {
  const theme = useTheme();

  const speed =
    g.generation_time !== null &&
    g.generation_time !== undefined &&
    g.generation_time > 0 &&
    g.tokens_completion !== null &&
    g.tokens_completion !== undefined &&
    g.tokens_completion > 0
      ? g.tokens_completion / (g.generation_time / 1000)
      : null;

  return (
    <View>
      <SectionHeader title="Performance" />
      <Surface level="base" padding={theme.spacing.lg}>
        <Field
          label="Latency"
          value={num(g.latency, (n) => formatDuration(n))}
          note="Total request time as OpenRouter measured it."
        />
        <Field
          label="Time to first byte"
          value={num(g.first_byte_time, (n) => formatDuration(n))}
          note="Queue plus provider time before the first token."
        />
        <Field
          label="Generation time"
          value={num(g.generation_time, (n) => formatDuration(n))}
          note="Streaming window — first byte to last token."
        />
        {g.moderation_latency === null || g.moderation_latency === undefined ? null : (
          <Field
            label="Moderation latency"
            value={formatDuration(g.moderation_latency)}
            note="Only sent when the request went through moderation."
          />
        )}
        {speed === null ? null : (
          <Field
            label="Output speed"
            value={formatRate(speed, 'tokens/s')}
            note="Completion tokens ÷ generation time. Derived on-device, not reported."
            tone="accent"
          />
        )}

        <View style={{ height: theme.spacing.md }} />
        <Divider />
        <View style={{ height: theme.spacing.md }} />

        <Field
          label="Finish reason"
          value={text(g.finish_reason)}
          unavailable={g.finish_reason === null || g.finish_reason === undefined}
          note="OpenRouter’s normalised value."
        />
        <Field
          label="Native finish reason"
          value={text(g.native_finish_reason)}
          unavailable={g.native_finish_reason === null || g.native_finish_reason === undefined}
          note="The provider’s own value, verbatim. tool_calls and stop map onto different normalised names."
        />
      </Surface>
    </View>
  );
}

/* --------------------------------------------------------------- routing -- */

function RoutingSection({ g }: { g: Generation }) {
  const theme = useTheme();

  const simple: { label: string; value: string | null | undefined; note?: string }[] = [
    { label: 'Data region', value: g.data_region, note: 'Where this request was processed.' },
    { label: 'Service tier', value: g.service_tier },
    { label: 'Router', value: g.router },
    { label: 'API type', value: g.api_type },
    { label: 'Origin', value: g.origin },
    { label: 'Workspace', value: g.workspace_id },
    { label: 'Session', value: g.session_id },
    { label: 'External user', value: g.external_user },
    { label: 'App', value: g.app_id === null || g.app_id === undefined ? null : String(g.app_id) },
    { label: 'Preset', value: g.preset_id },
    {
      label: 'Response cache',
      value: g.response_cache_source_id,
      note: 'Set when OpenRouter served this from its own response cache.',
    },
  ];
  const present = simple.filter((entry) => text(entry.value, '') !== '');

  const long: { label: string; value: string | null | undefined; note?: string }[] = [
    { label: 'Request id', value: g.request_id, note: 'OpenRouter’s per-request trace id.' },
    { label: 'User agent', value: g.user_agent },
    { label: 'HTTP referer', value: g.http_referer },
    {
      label: 'Upstream id',
      value: g.upstream_id,
      note: 'The provider’s own id for this completion.',
    },
  ];
  const presentLong = long.filter((entry) => text(entry.value, '') !== '');

  return (
    <View>
      <SectionHeader title="Routing" />
      <Surface level="base" padding={theme.spacing.lg}>
        {present.length === 0 && presentLong.length === 0 ? (
          <Text variant="callout" tone="tertiary">
            OpenRouter reported no routing metadata for this request.
          </Text>
        ) : null}

        {present.length > 0
          ? present.map((entry, i) => (
              <View key={entry.label} style={i === 0 ? undefined : { marginTop: theme.spacing.md }}>
                <Field
                  label={entry.label}
                  value={text(entry.value)}
                  tone="secondary"
                  note={entry.note}
                />
              </View>
            ))
          : null}

        {presentLong.length > 0 ? (
          <View style={{ marginTop: theme.spacing.lg, gap: theme.spacing.lg }}>
            <Divider />
            {presentLong.map((entry) => (
              <StackedField
                key={entry.label}
                label={entry.label}
                value={text(entry.value)}
                note={entry.note}
              />
            ))}
          </View>
        ) : null}
      </Surface>

      <MediaSection g={g} />
    </View>
  );
}

/** The non-text modality counters. Shown only when something was sent. */
function MediaSection({ g }: { g: Generation }) {
  const theme = useTheme();
  const rows: { label: string; value: number | null | undefined; unit: string }[] = [
    { label: 'Media in prompt', value: g.num_media_prompt, unit: 'items' },
    { label: 'Audio in prompt', value: g.num_input_audio_prompt, unit: 'items' },
    { label: 'Media in completion', value: g.num_media_completion, unit: 'items' },
    { label: 'Search results', value: g.num_search_results, unit: 'results' },
    { label: 'Fetches', value: g.num_fetches, unit: 'fetches' },
  ];
  const present = rows.filter((r) => r.value !== null && r.value !== undefined);
  const engine = text(g.web_search_engine, '');

  if (present.length === 0 && engine === '') return null;

  return (
    <View style={{ marginTop: theme.spacing.xl }}>
      <SectionHeader title="Tools & media" />
      <Surface level="base" padding={theme.spacing.lg}>
        {engine === '' ? null : <Field label="Web search engine" value={engine} tone="secondary" />}
        {present.map((row, i) => (
          <View
            key={row.label}
            style={i === 0 && engine === '' ? undefined : { marginTop: theme.spacing.md }}
          >
            <Field
              label={row.label}
              value={num(row.value, (n) => formatInteger(n))}
              tone="secondary"
              note={row.unit}
            />
          </View>
        ))}
      </Surface>
    </View>
  );
}

/* ------------------------------------------------------------- waterfall -- */

function WaterfallSection({ g }: { g: Generation }) {
  const theme = useTheme();
  const chain = g.provider_responses ?? null;

  /**
   * Distinguishes *attempts* from *providers*: OpenRouter may retry the same
   * provider before falling back, so "3 providers were tried" is a different
   * and more useful fact from "3 attempts were made", and conflating them
   * would overstate the fallback.
   */
  const summary = useMemo(() => {
    if (!chain || chain.length === 0) return null;

    let successIndex = -1;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const entry = chain[i];
      if (entry && isSuccess(entry.status)) {
        successIndex = i;
        break;
      }
    }

    const before = successIndex >= 0 ? chain.slice(0, successIndex) : chain;
    const failedProviders = new Set<string>();
    for (const entry of before) {
      const name = text(entry?.provider_name, '');
      if (name !== '') failedProviders.add(name);
    }

    const allProviders = new Set<string>();
    for (const entry of chain) {
      const name = text(entry?.provider_name, '');
      if (name !== '') allProviders.add(name);
    }

    return {
      successIndex,
      attemptsBefore: before.length,
      failedProviderCount: failedProviders.size,
      providerCount: allProviders.size,
    };
  }, [chain]);

  if (!chain || chain.length === 0) {
    return (
      <View>
        <SectionHeader title="Provider waterfall" />
        <Note body="OpenRouter did not send an upstream attempt chain for this request. It is populated once a provider was actually contacted, and stays empty for a request rejected before routing." />
      </View>
    );
  }

  const total = chain.length;
  const succeeded = summary ? summary.successIndex : -1;
  const attemptsBefore = summary ? summary.attemptsBefore : 0;
  const failedProviders = summary ? summary.failedProviderCount : 0;
  const providerCount = summary ? summary.providerCount : 0;
  const winner = succeeded >= 0 ? chain[succeeded] : undefined;

  const headline =
    succeeded < 0
      ? `No attempt in the chain returned a success status. All ${total} ${
          total === 1 ? 'attempt' : 'attempts'
        } failed.`
      : attemptsBefore === 0
        ? total === 1
          ? 'Served on the first attempt — no fallback was needed.'
          : `Served on the first of ${total} attempts.`
        : `${attemptsBefore} ${
            attemptsBefore === 1 ? 'attempt' : 'attempts'
          } across ${failedProviders} ${
            failedProviders === 1 ? 'provider' : 'providers'
          } failed before ${text(winner?.provider_name, 'this one')} answered${
            providerCount > failedProviders + 1 ? `, ${providerCount} providers in total.` : '.'
          }`;

  // No grouped accessible wrapper: `accessible` on a container collapses
  // the whole subtree into ONE screen-reader stop, swallowing each
  // AttemptRow's richer per-attempt label (model, endpoint, BYOK, tier)
  // into a single uninterrupted announcement. The headline is its own
  // stop and every attempt row is individually focusable — the same
  // pattern the retry-history rows in GenerationErrorSection use.
  return (
    <View>
      <SectionHeader title="Provider waterfall" />
      <Text
        variant="callout"
        tone="secondary"
        accessible
        accessibilityLabel={headline}
        style={{ marginBottom: theme.spacing.md }}
      >
        {headline}
      </Text>
      <View style={{ gap: theme.spacing.sm }}>
        {chain.map((entry, i) =>
          entry ? (
            <AttemptRow
              key={`${i}-${entry.id ?? entry.endpoint_id ?? 'attempt'}`}
              attempt={entry}
              index={i}
              total={total}
            />
          ) : null
        )}
      </View>
    </View>
  );
}

/* --------------------------------------------------------------- content -- */

function ContentSection({ query }: { query: ReturnType<typeof useGenerationContent> }) {
  const theme = useTheme();
  const online = useIsOnline();
  const offlinePending = isOfflinePending(query.isPending, query.fetchStatus, online);

  const error = query.isError ? toApiError(query.error) : null;
  const hasRetained = query.data !== undefined;
  const unavailable = error !== null && isContentUnavailable(error) && !hasRetained;
  const nothingStored =
    !query.isPending &&
    !query.isError &&
    query.data !== undefined &&
    query.data.input === null &&
    query.data.output === null &&
    (query.data.error === null || query.data.error === undefined);

  const resolved = query.data ? resolveInput(query.data.input) : null;

  return (
    <View>
      <SectionHeader title="Stored content" />

      {offlinePending ? (
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={() => void query.refetch()}
          busy={query.isFetching}
          compact
        />
      ) : null}

      {query.isPending && !offlinePending ? (
        <Surface level="base" padding={theme.spacing.lg}>
          <SkeletonPulse>
            <Skeleton width="40%" height={11} />
            <Skeleton width="100%" height={64} style={{ marginTop: theme.spacing.md }} />
            <Skeleton width="100%" height={64} style={{ marginTop: theme.spacing.md }} />
          </SkeletonPulse>
        </Surface>
      ) : null}

      {unavailable ? (
        <Note
          title="Not logged for this request"
          body="OpenRouter only stores a request’s prompt and completion when Input & Output Logging is enabled on the account at the moment the generation runs. There is no backfill — turning logging on now cannot recover this one. Nothing is wrong with the request; the content simply was never kept."
        />
      ) : null}

      {error && !unavailable && !hasRetained ? (
        <ErrorState
          error={error}
          onRetry={() => void query.refetch()}
          compact
          busy={query.isFetching}
        />
      ) : null}

      {error && hasRetained ? (
        <PartialNotice
          failedCount={1}
          noun="content refresh"
          onRetry={() => void query.refetch()}
        />
      ) : null}

      {nothingStored ? (
        <Note
          body={`${NOT_RECORDED}. This generation carries no stored prompt, completion, or error — either logging was off when it ran, or the response was an error with nothing retained.`}
        />
      ) : null}

      {query.data && (resolved || query.data.output) ? (
        <View style={{ gap: theme.spacing.lg }}>
          {resolved?.kind === 'prompt' ? (
            <ContentBlock label="Prompt" body={resolved.body} />
          ) : null}

          {resolved?.kind === 'messages' ? <MessageList items={resolved.items} /> : null}

          {resolved?.kind === 'other' ? (
            <ContentBlock
              label="Input (unrecognised shape)"
              body={resolved.body}
              total={resolved.total}
            />
          ) : null}

          {query.data.output?.completion ? (
            <ContentBlock label="Completion" body={query.data.output.completion} />
          ) : null}

          {query.data.output?.reasoning ? (
            <ContentBlock label="Reasoning" body={query.data.output.reasoning} limit={1200} />
          ) : null}

          {!resolved && !query.data.output?.completion && !query.data.output?.reasoning ? (
            <Note body={NOT_RECORDED} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * A 404/403 here means "logging was off", not "something broke". Those two
 * outcomes must not share a visual treatment: one is a calm explanation, the
 * other is a retry.
 */
function isContentUnavailable(error: ApiError): boolean {
  // Both 403 flavours count: `forbidden` is the per-record one this route
  // actually produces, `forbidden_management_key` the explicit
  // management-hint 403. Neither should be rendered as a retryable failure.
  return (
    error.kind === 'not_found' ||
    error.kind === 'forbidden' ||
    error.kind === 'forbidden_management_key'
  );
}

/* --------------------------------------------------------- error history -- */

function GenerationErrorSection({ content }: { content: GenerationContent }) {
  const theme = useTheme();
  const error = content.error;
  if (!error) return null;

  const history = error.previous_errors ?? [];
  // A recorded failure with no status is still a failure; "HTTP null" is not a
  // status, it is the absence of one rendered as text.
  const statusText =
    error.status === null || error.status === undefined ? NOT_REPORTED : `HTTP ${error.status}`;
  const summary = `${error.provider_name ? `${error.provider_name}, ` : ''}status ${
    error.status === null || error.status === undefined ? NOT_REPORTED : error.status
  }`;

  return (
    <View>
      <SectionHeader title="Generation error" />
      <Surface level="base" padding={theme.spacing.lg}>
        <View style={styles.errorHead}>
          <Chip label={statusText} tone="danger" />
          {error.provider_name ? <Chip label={error.provider_name} tone="warning" /> : null}
        </View>

        <Text variant="bodyStrong" tone="danger" selectable style={{ marginTop: theme.spacing.md }}>
          {text(error.message, 'OpenRouter recorded the failure without a message.')}
        </Text>

        {error.raw ? (
          <View style={{ marginTop: theme.spacing.md }}>
            <ContentBlock label="Raw provider response" body={error.raw} limit={900} />
          </View>
        ) : null}

        {history.length > 0 ? (
          <View style={{ marginTop: theme.spacing.lg }}>
            <Divider />
            <Text variant="overline" tone="tertiary" style={{ marginTop: theme.spacing.lg }}>
              {`Retry history · ${history.length} earlier ${history.length === 1 ? 'attempt' : 'attempts'}`}
            </Text>
            <Text variant="caption" tone="tertiary" style={{ marginTop: 4 }}>
              Providers OpenRouter tried before the one that produced this failure.
            </Text>
            <View style={{ marginTop: theme.spacing.md, gap: theme.spacing.md }}>
              {history.map((attempt, i) => (
                <View
                  key={`${i}-${attempt.code}`}
                  style={[styles.attempt, { borderColor: theme.colors.border }]}
                  accessible
                  accessibilityLabel={[
                    `Earlier attempt ${i + 1}`,
                    attempt.provider_name ?? 'unnamed provider',
                    ...(attempt.code !== null && attempt.code !== undefined
                      ? [`code ${attempt.code}`]
                      : []),
                    attempt.message ?? 'no message',
                  ].join(', ')}
                >
                  <View style={styles.attemptHead}>
                    <View style={styles.attemptIndex}>
                      <Text variant="captionStrong" tone="tertiary" tabular>
                        {String(i + 1).padStart(2, '0')}
                      </Text>
                    </View>
                    <Text variant="bodyStrong" style={styles.attemptProvider} numberOfLines={2}>
                      {text(attempt.provider_name, 'Unnamed provider')}
                    </Text>
                    {attempt.code !== null && attempt.code !== undefined ? (
                      <Chip label={String(attempt.code)} tone="warning" />
                    ) : null}
                  </View>
                  {attempt.message ? (
                    <Text variant="caption" tone="secondary" style={{ marginTop: 4 }} selectable>
                      {attempt.message}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          </View>
        ) : (
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
            No earlier attempts were recorded — this was the only provider contacted.
          </Text>
        )}

        <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.lg }}>
          {`${summary}. A non-2xx here is the reason the request may still be billed — OpenRouter charges for provider time already spent.`}
        </Text>
      </Surface>
    </View>
  );
}

/* ------------------------------------------------------------- clipboard -- */

/**
 * A plain-text digest of everything the app can see about this request. Built
 * for pasting into an issue: it is the same data the screen shows, with nulls
 * written as `null` rather than dropped, so a report never implies a field was
 * present when it was not.
 */
function buildDebugSummary(g: Generation): string {
  const line = (key: string, value: unknown): string => `${key}: ${value ?? 'null'}`;

  const lines: string[] = [
    'OpenRouter — generation debug summary',
    '',
    '— header —',
    line('id', g.id),
    line('upstream_id', g.upstream_id),
    line('model', g.model),
    line('provider_name', g.provider_name),
    line('created_at', g.created_at),
    line('app_id', g.app_id),
    line('streamed', g.streamed),
    line('cancelled', g.cancelled),
    line('is_byok', g.is_byok),
    '',
    '— cost (USD) —',
    line('total_cost', g.total_cost),
    line('usage', g.usage),
    line('cache_discount', g.cache_discount),
    line('upstream_inference_cost', g.upstream_inference_cost),
    '',
    '— tokens (OpenRouter accounted) —',
    line('tokens_prompt', g.tokens_prompt),
    line('tokens_completion', g.tokens_completion),
    '',
    '— tokens (provider native) —',
    line('native_tokens_prompt', g.native_tokens_prompt),
    line('native_tokens_completion', g.native_tokens_completion),
    line('native_tokens_reasoning', g.native_tokens_reasoning),
    line('native_tokens_cached', g.native_tokens_cached),
    line('native_tokens_completion_images', g.native_tokens_completion_images),
    '',
    '— performance (ms) —',
    line('latency', g.latency),
    line('first_byte_time', g.first_byte_time),
    line('generation_time', g.generation_time),
    line('moderation_latency', g.moderation_latency),
    line('finish_reason', g.finish_reason),
    line('native_finish_reason', g.native_finish_reason),
    '',
    '— routing —',
    line('data_region', g.data_region),
    line('service_tier', g.service_tier),
    line('router', g.router),
    line('origin', g.origin),
    line('user_agent', g.user_agent),
    line('http_referer', g.http_referer),
    line('workspace_id', g.workspace_id),
    line('request_id', g.request_id),
    line('session_id', g.session_id),
    line('api_type', g.api_type),
    line('preset_id', g.preset_id),
    line('external_user', g.external_user),
    line('response_cache_source_id', g.response_cache_source_id),
    '',
    '— tools & media —',
    line('num_media_prompt', g.num_media_prompt),
    line('num_input_audio_prompt', g.num_input_audio_prompt),
    line('num_media_completion', g.num_media_completion),
    line('num_search_results', g.num_search_results),
    line('num_fetches', g.num_fetches),
    line('web_search_engine', g.web_search_engine),
    '',
    '— provider waterfall —',
  ];

  const chain = g.provider_responses ?? [];
  if (chain.length === 0) {
    lines.push('(no upstream attempts recorded)');
  } else {
    chain.forEach((entry, i) => {
      lines.push(
        [
          `attempt ${i + 1}`,
          `status=${entry.status}`,
          `provider=${entry.provider_name ?? 'null'}`,
          `latency_ms=${entry.latency ?? 'null'}`,
          `model=${entry.model_permaslug ?? 'null'}`,
          `endpoint_id=${entry.endpoint_id ?? 'null'}`,
          `id=${entry.id ?? 'null'}`,
          `is_byok=${entry.is_byok ?? 'null'}`,
          `routed_service_tier=${entry.routed_service_tier ?? 'null'}`,
        ].join('  ')
      );
    });
  }

  return lines.join('\n');
}

const styles = StyleSheet.create({
  field: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  fieldLabel: { flex: 1 },
  fieldValueWrap: { flex: 1, alignItems: 'flex-end' },
  fieldValue: { textAlign: 'right' },
  stacked: {},
  explain: { marginTop: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  verdictRow: { flexDirection: 'row', alignItems: 'center' },
  verdictText: { flexShrink: 1 },
  idRow: { flexDirection: 'row', alignItems: 'flex-start' },
  generationId: { flex: 1, flexShrink: 1 },
  skeletonChips: { flexDirection: 'row', gap: 8, marginTop: 12 },
  // Three token counts side by side do not fit a 320pt phone — `formatTokens`
  // can return eight digits. The row wraps and each cell takes a basis, so a
  // narrow screen reflows to two-and-one instead of running off the edge.
  tokenStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 12 },
  tokenStat: { flexGrow: 1, flexBasis: 96, minWidth: 0 },
  attempt: { borderWidth: 0.5, borderRadius: 12, padding: 12 },
  attemptHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  attemptIndex: { width: 20 },
  attemptProvider: { flex: 1 },
  attemptMeta: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8 },
  attemptMetaCell: { minWidth: 76 },
  attemptModel: { flex: 1 },
  attemptTags: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  block: {},
  message: { borderWidth: 0.5, borderRadius: 12, padding: 12 },
  messageHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  errorHead: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
});
