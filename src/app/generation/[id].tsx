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
import { Stack, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import React, { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  InteractionManager,
  PixelRatio,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
  type Text as RNText,
} from 'react-native';

import { FreshnessNote } from '../../components/FreshnessNote';
import {
  Button,
  Chip,
  CLIPBOARD_AUTO_CLEAR_CLAIM,
  Disclosure,
  EmptyState,
  PartialNotice,
  ErrorState,
  isOfflinePending,
  IconButton,
  InlineLink,
  MoneyDisplay,
  NO_KEY_HEADLINES,
  NoKeyState,
  Notice,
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
import { useIsAppActive, useIsOnline, useTabFocused } from '../../hooks/useTabWarm';
import { LOGS_URL } from '../../lib/api/capabilities';
import { clearCopiedSecretNow, rememberCopiedText } from '../../lib/storage/clipboardSecret';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import {
  GENERATION_ID_MAX_LENGTH,
  validGenerationId,
  type Generation,
  type GenerationContent,
} from '../../lib/api/schemas';
import { openExternalOrSay } from '../../lib/external';
import {
  formatLastUpdated,
  formatRelative,
  formatTimestamp,
  hasImpossibleCalendarPrefix,
} from '../../lib/format/dates';
import {
  formatDuration,
  formatInteger,
  formatMoney,
  formatRate,
  formatTokens,
} from '../../lib/format/numbers';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import {
  useCan,
  useCredentialPending,
  useCredentialStore,
  useIsRevalidating,
} from '../../state/credential';
import { acquireScreenCaptureProtection, hasCaptureProtectionGap } from '../../lib/screenCapture';

/* ------------------------------------------------------------ placeholders -- */

/**
 * The one string that means "OpenRouter did not report this". Used wherever a
 * null could otherwise be misread as a real zero, a real empty string, or a
 * bug in the app.
 */
const NOT_REPORTED = 'Not reported';

/** Same idea, for the stored-content surface, where nothing was recorded. */
const NOT_RECORDED = 'Not recorded';

/** Spoken/shown when a read is paused offline and will resume on reconnect. */
const WAITING_FOR_CONNECTION =
  'Waiting for connection — will retry automatically when you are back online.';

/**
 * The one capture-failure sentence, shared by the header warning and the
 * engage-failure announcement so the two can never drift apart again. Web
 * names the browser limitation; native names the device.
 */
const CAPTURE_UNAVAILABLE =
  Platform.OS === 'web'
    ? 'Browser screenshots and screen-sharing cannot be blocked — stored content below can be captured.'
    : 'Screen capture could not be blocked on this device — stored content below can be captured.';

/** Real public OpenRouter pages, opened when the API cannot answer something. */
const DOCS_URL = 'https://openrouter.ai/docs/api-reference/generation/get-generation';
const LOGS_DESTINATION = 'openrouter.ai/logs';
const DOCS_DESTINATION = 'openrouter.ai/docs/api-reference/generation/get-generation';

/**
 * Every external exit goes through `openExternalOrSay` so a browser-less
 * device announces the failure instead of leaving a dead tap — the hint on
 * these links promises "Opens openrouter.ai in your browser", and on the
 * 404/403 recovery cards these buttons are the only way out.
 */
function openLogsPage(): void {
  void openExternalOrSay(LOGS_URL, announce, LOGS_DESTINATION);
}
function openDocsPage(): void {
  void openExternalOrSay(DOCS_URL, announce, DOCS_DESTINATION);
}

/**
 * Single-line metadata hygiene (#2): server strings that land in a chip, a
 * row, an accessibility label or the debug summary are collapsed to one
 * line — whitespace runs (newlines included) become one space, C0/C1 and
 * BiDi controls are stripped so a value cannot spoof a fake field line,
 * and the result is capped so a megabyte of provider_name cannot be
 * retained in a row. Prompt/completion bodies never pass through here.
 */
const SINGLE_LINE_MAX = 256;
function sanitizeSingleLine(value: string): string {
  const collapsed = value
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > SINGLE_LINE_MAX
    ? `${collapsed.slice(0, SINGLE_LINE_MAX - 1)}…`
    : collapsed;
}

function text(value: string | null | undefined, fallback = NOT_REPORTED): string {
  if (value === null || value === undefined) return fallback;
  const cleaned = sanitizeSingleLine(value);
  return cleaned.length === 0 ? fallback : cleaned;
}

/**
 * Verbatim-but-safe display text (#9): BiDi/C0/C1 controls are stripped but
 * line breaks and tabs survive, and there is NO length cap — callers that
 * need a bound apply `truncate` themselves and say so. Used for the main
 * error message and the stacked routing ids, whose whole purpose is to be
 * read/copied in full; routing them through `text()` silently capped them
 * at 256 chars while selectable copy presented the slice as complete.
 */
function displayText(value: string | null | undefined, fallback = NOT_REPORTED): string {
  if (value === null || value === undefined) return fallback;
  const cleaned = value
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
    .trim();
  return cleaned.length === 0 ? fallback : cleaned;
}

/**
 * The one nothing-stored predicate (#18): settled, no query error, no input,
 * no completion/reasoning (an all-null output object is nothing stored,
 * exactly like a null output), and no recorded error. Shared by the header
 * verdict, the body reveal edge and the content section so the same empty
 * payload gets the same treatment spelled three ways no longer possible.
 */
function isNothingStored(
  data: GenerationContent | undefined,
  isPending: boolean,
  isError: boolean
): boolean {
  return (
    !isPending &&
    !isError &&
    data !== undefined &&
    // Nullish, not strict null: the schema declares `input` nullish, so a
    // settled payload with the key omitted parses as `undefined` — and must
    // get the same nothing-stored verdict as an explicit null (#12).
    data.input == null &&
    !data.output?.completion &&
    !data.output?.reasoning &&
    (data.error === null || data.error === undefined)
  );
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

/**
 * Clamp an arithmetic result to the finite double range. Extreme server
 * values overflow naive arithmetic to Infinity (1e308 − −1e308, a token sum
 * past the finite range, a speed over a subnormal generation time), which
 * the exponential formatters render as '—' — a fabricated absence.
 * Saturated, the same figures render at their true magnitude instead.
 */
function saturate(value: number): number {
  return value > Number.MAX_VALUE
    ? Number.MAX_VALUE
    : value < -Number.MAX_VALUE
      ? -Number.MAX_VALUE
      : value;
}

/** Never truncate silently: say so, and say how much was dropped. */
function truncate(value: string, limit = 1200): { text: string; clipped: boolean; total: number } {
  if (value.length <= limit) return { text: value, clipped: false, total: value.length };
  return { text: value.slice(0, limit), clipped: true, total: value.length };
}

/* ------------------------------------------------------------- primitives -- */

/**
 * Rendered-length promotion threshold (#7): a `Field` value longer than
 * this cannot share the label-left/value-right row at 360dp and 2x type —
 * it wraps into a tall narrow right-aligned block. Promotion is by the
 * length actually rendered, never by field identity, so a 60-char origin
 * and a 60-char request id get the same full-width mono treatment.
 */
const STACKED_VALUE_THRESHOLD = 28;

function needsStackedValue(value: string): boolean {
  return value.length > STACKED_VALUE_THRESHOLD;
}

/**
 * The one selectable routing-id field list (#5): `RoutingSection` renders
 * exactly these as stacked mono fields, and the body's long-press copy
 * disclosure keys off exactly this list — so a field can never be rendered
 * copyable without also counting toward the copies-survive-wipe warning.
 */
type RoutingIdFieldKey =
  | 'request_id'
  | 'workspace_id'
  | 'session_id'
  | 'external_user'
  | 'response_cache_source_id'
  | 'user_agent'
  | 'http_referer'
  | 'upstream_id';

const ROUTING_ID_FIELDS: { label: string; key: RoutingIdFieldKey; note?: string }[] = [
  { label: 'Request id', key: 'request_id', note: 'OpenRouter’s per-request trace id.' },
  { label: 'Workspace', key: 'workspace_id' },
  { label: 'Session', key: 'session_id' },
  { label: 'External user', key: 'external_user' },
  {
    label: 'Response cache',
    key: 'response_cache_source_id',
    note: 'Set when OpenRouter served this from its own response cache.',
  },
  { label: 'User agent', key: 'user_agent' },
  { label: 'HTTP referer', key: 'http_referer' },
  {
    label: 'Upstream id',
    key: 'upstream_id',
    note: 'The provider’s own id for this completion.',
  },
];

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
      <View style={styles.fieldRow}>
        <Text variant="callout" tone="secondary" style={styles.fieldLabel}>
          {label}
        </Text>
        <Text
          variant={mono ? 'mono' : 'callout'}
          tone={unavailable ? 'tertiary' : tone}
          tabular={!mono}
          style={styles.fieldValue}
        >
          {value}
        </Text>
      </View>
      {note ? (
        <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
          {note}
        </Text>
      ) : null}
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
    <View
      style={styles.stacked}
      accessible
      accessibilityLabel={`${label}: ${value}${note ? `. ${note}` : ''}`}
    >
      <Text variant="callout" tone="secondary">
        {label}
      </Text>
      <Text
        variant="mono"
        tone={unavailable ? 'tertiary' : 'primary'}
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

function Note({
  title,
  body,
  tone = 'neutral',
}: {
  title?: string;
  body: string;
  tone?: 'neutral' | 'warning';
}) {
  return (
    <Notice
      tone={tone === 'warning' ? 'warning' : 'info'}
      title={title ?? (tone === 'warning' ? 'Worth knowing' : 'Note')}
      body={body}
      level="sunken"
      compact
    />
  );
}

function ContentBlock({
  label,
  body,
  limit = 1600,
  total: totalOverride,
  totalIsLowerBound = false,
}: {
  label: string;
  body: string;
  limit?: number;
  /** Honest length of the unabridged value when `body` is a bounded rendering. */
  total?: number;
  /** Depth-capped walk: `total` is a floor, not the exact length (#22). */
  totalIsLowerBound?: boolean;
}) {
  const theme = useTheme();
  const truncated = truncate(body, limit);
  const shown = truncated.text;
  const total = totalOverride ?? truncated.total;
  const clipped = truncated.clipped || total > body.length || totalIsLowerBound;
  const totalLabel = `${totalIsLowerBound ? 'at least ' : ''}${formatInteger(total)} ${
    total === 1 ? 'character' : 'characters'
  }`;
  return (
    <View style={styles.block}>
      <Text variant="overline" tone="tertiary">
        {label}
        <Text variant="overline" tone="tertiary">
          {`  ${totalLabel}`}
        </Text>
      </Text>
      <Surface level="sunken" padding={theme.spacing.md} style={{ marginTop: theme.spacing.xs }}>
        <Text variant="mono" selectable>
          {shown}
        </Text>
        {clipped ? (
          <View style={{ marginTop: theme.spacing.sm, gap: theme.spacing.xs }}>
            <Text variant="caption" tone="warning">
              {totalOverride !== undefined
                ? `Showing a bounded rendering of ${totalIsLowerBound ? 'at least ' : ''}${formatInteger(total)} ${total === 1 ? 'character' : 'characters'} in the full JSON. Select and copy the rest from the OpenRouter logs page.`
                : `Showing the first ${formatInteger(limit)} of ${formatInteger(total)} ${total === 1 ? 'character' : 'characters'}. Select and copy the rest from the OpenRouter logs page.`}
            </Text>
            <InlineLink
              role="link"
              label="Open the OpenRouter logs page for the full text"
              accessibilityHint="Opens openrouter.ai in your browser"
              onPress={openLogsPage}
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

const AttemptRow = memo(function AttemptRow({
  attempt,
  index,
  total,
}: {
  attempt: Attempt;
  index: number;
  total: number;
}) {
  const theme = useTheme();
  const fontScaleRaw = PixelRatio.getFontScale();
  const fontScale = Number.isFinite(fontScaleRaw) ? Math.min(2, Math.max(1, fontScaleRaw)) : 1;
  const position = `${index + 1} of ${total}`;
  const provider = text(attempt.provider_name, 'Unnamed provider');
  const model = text(attempt.model_permaslug, 'Model not reported');
  const latency = num(attempt.latency, (n) => formatDuration(n), 'Latency not reported');
  const latencyVisible =
    attempt.latency === null || attempt.latency === undefined || !Number.isFinite(attempt.latency)
      ? '—'
      : latency;
  const ok = isSuccess(attempt.status);

  const details = [
    `attempt ${position}`,
    provider,
    attempt.status === null || attempt.status === undefined
      ? 'no status reported'
      : `status ${attempt.status}`,
    latency,
    model,
    attempt.endpoint_id ? `endpoint ${text(attempt.endpoint_id)}` : null,
    attempt.is_byok ? 'your own key' : null,
    attempt.routed_service_tier ? `${text(attempt.routed_service_tier)} tier` : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <View
      style={[
        styles.attempt,
        {
          borderWidth: theme.hairline,
          borderRadius: theme.radius.md,
          padding: theme.spacing.md,
        },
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
        <View style={[styles.attemptIndex, { flexShrink: 0, minWidth: Math.ceil(20 * fontScale) }]}>
          <Text variant="captionStrong" tone="tertiary" tabular numberOfLines={1}>
            {String(index + 1).padStart(2, '0')}
          </Text>
        </View>
        <Text variant="bodyStrong" style={styles.attemptProvider} numberOfLines={2}>
          {provider}
        </Text>
        <Chip label={statusLabel(attempt.status)} tone={statusTone(attempt.status)} />
      </View>

      <View style={styles.attemptMeta}>
        <Text
          variant="caption"
          tone="tertiary"
          tabular
          numberOfLines={1}
          style={[styles.attemptMetaCell, { minWidth: Math.ceil(56 * fontScale) }]}
        >
          {latencyVisible}
        </Text>
        <Text variant="caption" tone="tertiary" numberOfLines={2} style={styles.attemptModel}>
          {model}
        </Text>
      </View>

      {attempt.endpoint_id || attempt.is_byok || attempt.routed_service_tier ? (
        <View style={styles.attemptTags}>
          {attempt.endpoint_id ? <Chip label={text(attempt.endpoint_id)} /> : null}
          {attempt.is_byok ? <Chip label="BYOK" tone="info" /> : null}
          {attempt.routed_service_tier ? (
            <Chip label={`${text(attempt.routed_service_tier)} tier`} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/* ---------------------------------------------------------------- content -- */

type ResolvedInput =
  | { kind: 'prompt'; body: string }
  | { kind: 'messages'; items: unknown[] }
  | { kind: 'other'; body: string; total: number; totalIsLowerBound: boolean };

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
    return {
      kind: 'other',
      body: bounded.text,
      total: bounded.total,
      totalIsLowerBound: bounded.totalIsLowerBound,
    };
  }

  const record = input as Record<string, unknown>;

  if (typeof record.prompt === 'string') {
    return { kind: 'prompt', body: record.prompt };
  }
  if (Array.isArray(record.messages)) {
    return { kind: 'messages', items: record.messages };
  }
  const bounded = boundedJson(record);
  return {
    kind: 'other',
    body: bounded.text,
    total: bounded.total,
    totalIsLowerBound: bounded.totalIsLowerBound,
  };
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

function boundedJson(value: unknown): { text: string; total: number; totalIsLowerBound: boolean } {
  let out = '';
  let total = 0;
  // Depth-capped subtrees are replaced by a constant, so past the cap the
  // accumulated total is a floor, not the exact length (#22). Circular
  // references are known constants and do not taint it. The same flag takes
  // over once walking stops at the output cap (#5): past it the total is a
  // floor, and the remaining structure is never visited at all.
  let totalIsLowerBound = false;
  const append = (s: string) => {
    total += s.length;
    if (out.length >= BOUNDED_JSON_MAX_OUTPUT) return;
    out += s.slice(0, BOUNDED_JSON_MAX_OUTPUT - out.length);
  };
  /**
   * Exact JSON-escaped length of `s` (quotes included) without materialising
   * the escaped copy: a multi-MB base64 string is scanned by one native
   * regex pass that only visits characters needing an escape. Extras over
   * the raw length: quote/backslash +1, short escapes (\b \t \n \f \r)
   * +1, other C0 controls +5 (`\uXXXX`), lone surrogates +5 (well-formed
   * `JSON.stringify` escapes them), valid surrogate pairs +0.
   */
  const escapedJsonLength = (s: string): number => {
    let extra = 0;
    const re = /["\\]|[\u0000-\u001F]|[\uD800-\uDFFF]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
      const code = m[0].charCodeAt(0);
      if (code === 0x22 || code === 0x5c) {
        extra += 1;
      } else if (code < 0x20) {
        extra +=
          code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 1 : 5;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = s.charCodeAt(m.index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          re.lastIndex += 1;
        } else {
          extra += 5;
        }
      } else {
        extra += 5;
      }
    }
    return s.length + 2 + extra;
  };
  const overCap = (): boolean => total >= BOUNDED_JSON_MAX_OUTPUT;
  const ancestors = new Set<unknown>();
  const walk = (v: unknown, depth: number, indent: string): void => {
    if (overCap()) {
      totalIsLowerBound = true;
      return;
    }
    if (v === null) return append('null');
    if (typeof v === 'string') {
      if (v.length > BOUNDED_JSON_STRING_KEEP) {
        const placeholder = JSON.stringify(
          `${v.slice(0, BOUNDED_JSON_STRING_KEEP)}…[${v.length} chars]`
        );
        append(placeholder);
        total += escapedJsonLength(v) - placeholder.length;
        return;
      }
      append(JSON.stringify(v));
      return;
    }
    if (typeof v === 'number' || typeof v === 'boolean') return append(String(v));
    if (v === undefined) return append('null');
    if (typeof v !== 'object') return append(JSON.stringify(String(v)) ?? 'null');
    if (depth >= BOUNDED_JSON_MAX_DEPTH || ancestors.has(v)) {
      if (!ancestors.has(v)) totalIsLowerBound = true;
      return append(ancestors.has(v) ? '"[Circular]"' : '"…"');
    }
    ancestors.add(v);
    try {
      const childIndent = indent + '  ';
      if (Array.isArray(v)) {
        if (v.length === 0) return append('[]');
        append('[\n');
        for (let i = 0; i < v.length; i += 1) {
          if (overCap()) {
            totalIsLowerBound = true;
            break;
          }
          append(childIndent);
          walk(v[i], depth + 1, childIndent);
          append(i < v.length - 1 ? ',\n' : '\n');
        }
        if (overCap()) totalIsLowerBound = true;
        else append(indent + ']');
        return;
      }
      // Mirror `JSON.stringify`: `undefined`/function/symbol values are
      // dropped from objects rather than rendered as a fabricated body.
      const entries = Object.entries(v as Record<string, unknown>).filter(
        ([, val]) => val !== undefined && typeof val !== 'function' && typeof val !== 'symbol'
      );
      if (entries.length === 0) return append('{}');
      append('{\n');
      for (let i = 0; i < entries.length; i += 1) {
        if (overCap()) {
          totalIsLowerBound = true;
          break;
        }
        const entry = entries[i];
        if (!entry) break;
        const [key, val] = entry;
        append(childIndent);
        if (key.length > BOUNDED_JSON_STRING_KEEP) {
          const keyPlaceholder = JSON.stringify(
            `${key.slice(0, BOUNDED_JSON_STRING_KEEP)}…[${key.length} chars]`
          );
          append(`${keyPlaceholder}: `);
          total += escapedJsonLength(key) - keyPlaceholder.length;
        } else {
          append(`${JSON.stringify(key)}: `);
        }
        walk(val, depth + 1, childIndent);
        append(i < entries.length - 1 ? ',\n' : '\n');
      }
      if (overCap()) totalIsLowerBound = true;
      else append(indent + '}');
    } finally {
      ancestors.delete(v);
    }
  };
  walk(value, 0, '');
  return { text: out, total, totalIsLowerBound };
}

/** One message from a `messages[]` array. Shape is detected, never assumed. */
const MessageItem = memo(
  forwardRef<RNText, { index: number; message: unknown }>(function MessageItem(
    { index, message },
    ref
  ) {
    const theme = useTheme();
    const record =
      message !== null && typeof message === 'object' ? (message as Record<string, unknown>) : null;
    // The role gets the same single-line hygiene as every other server
    // string on this screen: it is interpolated into the header line, so a
    // megabyte role or one carrying newlines/BiDi controls must not force
    // a seconds-long text layout or spoof a fake "Message N ·" header.
    const cleanedRole =
      record && typeof record.role === 'string' ? sanitizeSingleLine(record.role) : '';
    const role = cleanedRole !== '' ? cleanedRole : null;
    // A content-less record (tool_calls / function_call shapes, legacy
    // no-content messages) renders the WHOLE message as JSON — mirroring
    // `resolveInput`'s unrecognised-shape fallback — instead of fabricating
    // a '"undefined"' / '"null"' body and dropping the real payload.
    const rawContent = record ? record.content : message;
    const content =
      record && (rawContent === null || rawContent === undefined) ? message : rawContent;
    const bounded = useMemo(
      () =>
        typeof content === 'string'
          ? { text: content, total: content.length, totalIsLowerBound: false }
          : boundedJson(content),
      [content]
    );
    const truncated = truncate(bounded.text, 900);
    const shown = truncated.text;
    const total = bounded.total;
    const lowerBound = bounded.totalIsLowerBound;
    const clipped = truncated.clipped || total > bounded.text.length || lowerBound;

    return (
      <View
        style={[
          styles.message,
          {
            borderColor: theme.colors.border,
            borderWidth: theme.hairline,
            borderRadius: theme.radius.md,
            padding: theme.spacing.md,
            backgroundColor: theme.colors.surfaceSunken,
          },
        ]}
      >
        <View style={styles.messageHead}>
          <Text variant="overline" tone="tertiary" numberOfLines={2} style={styles.messageHeadRole}>
            {role ? `Message ${index + 1} · ${role}` : `Message ${index + 1}`}
          </Text>
          <Text
            variant="caption"
            tone="tertiary"
            tabular
            numberOfLines={1}
            style={styles.messageHeadCount}
          >
            {`${lowerBound ? 'at least ' : ''}${formatInteger(total)} ${
              total === 1 ? 'char' : 'chars'
            }`}
          </Text>
        </View>
        {/*
         * The forwarded ref lands on the body Text — a genuine accessibility
         * element — not the container View: on web `focus()` on a
         * non-focusable div is a no-op without `tabIndex`, and natively
         * `setAccessibilityFocus` needs an accessible node, so the
         * show-more focus successor only works when it targets this Text
         * (the Disclosure tabIndex pattern in States.tsx).
         */}
        <Text
          ref={ref}
          variant="mono"
          selectable
          style={{ marginTop: 4 }}
          {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
        >
          {shown}
        </Text>
        {clipped ? (
          <Text variant="caption" tone="warning" style={{ marginTop: theme.spacing.xs }}>
            {`Clipped for display (${lowerBound ? 'at least ' : ''}${formatInteger(total)} ${
              total === 1 ? 'character' : 'characters'
            } total).`}
          </Text>
        ) : null}
      </View>
    );
  })
);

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

/**
 * Spoken focus-successor line for Android (#4): `setAccessibilityFocus` is
 * an iOS-only stub in RN 0.86, so TalkBack focus cannot move to the first
 * newly revealed message — the header (same sanitized role `MessageItem`
 * shows) plus a bounded excerpt is announced instead, the Sheet/model
 * platform-split precedent folded into this list's own announcement.
 */
function messageFocusAnnouncement(message: unknown, index: number): string {
  const record =
    message !== null && typeof message === 'object' ? (message as Record<string, unknown>) : null;
  const cleanedRole =
    record && typeof record.role === 'string' ? sanitizeSingleLine(record.role) : '';
  const header =
    cleanedRole !== '' ? `Message ${index + 1} · ${cleanedRole}` : `Message ${index + 1}`;
  const content = record ? record.content : message;
  const excerpt = typeof content === 'string' ? sanitizeSingleLine(content) : '';
  if (excerpt === '') return header;
  const bounded = excerpt.length > 160 ? `${excerpt.slice(0, 159)}…` : excerpt;
  return `${header}: ${bounded}`;
}

const MessageList = memo(function MessageList({ items }: { items: readonly unknown[] }) {
  const theme = useTheme();
  // First page mounts with the (already deferred) payload; the rest page in
  // on demand so a hundreds-of-turns conversation never mounts whole. The
  // logs-page link stays for anything still beyond the last page shown.
  const [pages, setPages] = useState(1);
  // Adjust-state pattern: a different message list (new generation, refetch)
  // restarts at the first page instead of inheriting the old page depth.
  const [prevItems, setPrevItems] = useState(items);
  if (prevItems !== items) {
    setPrevItems(items);
    setPages(1);
  }
  // First page is a short 8 (the attempt/error first-page size) so the
  // reveal commit mounts a handful of cards, not forty; later pages add a
  // full MESSAGE_LIMIT at a time on an explicit press.
  const visibleCount = Math.min(items.length, 8 + MESSAGE_LIMIT * (pages - 1));
  const shown = items.slice(0, visibleCount);
  const hidden = items.length - shown.length;

  // Focus successor (#16, extended): EVERY press arms focus to the first
  // newly revealed message. Intermediate presses keep the button mounted
  // but push it a full page down the order — offscreen, with keyboard/SR
  // focus still on it — while the final press unmounts it outright; in
  // both cases focus must land on the first new card and scroll there.
  // One stable callback per index: an inline ref closure is a new
  // identity every render, so React would detach and reattach every
  // mounted message's ref (Map delete+set churn) on every parent
  // re-render — for nothing, since the refs are read only here.
  const itemRefs = useRef<Map<number, RNText | null>>(new Map());
  // One callback per mounted index, rebuilt only when the visible count
  // changes (a page turn reattaches refs once — ordinary re-renders keep
  // identical callback identities, so React never churns detach+attach).
  const itemRefCallbacks = useMemo(
    () =>
      Array.from({ length: visibleCount }, (_, i) => (node: RNText | null) => {
        if (node) itemRefs.current.set(i, node);
        else itemRefs.current.delete(i);
      }),
    [visibleCount]
  );
  const focusIndexRef = useRef<number | null>(null);
  useEffect(() => {
    const focusIndex = focusIndexRef.current;
    if (focusIndex === null) return;
    focusIndexRef.current = null;
    const node = itemRefs.current.get(focusIndex) ?? null;
    if (!node) return;
    try {
      // Platform-split focus successor (#4): web DOM-focuses the body
      // Text, iOS moves accessibility focus to it, and Android — where
      // `setAccessibilityFocus` is an empty stub in RN 0.86 — announces
      // the first new message's header/excerpt instead, so TalkBack
      // users land on the new content rather than on the Show-more
      // button the press just pushed a page down (or unmounted).
      if (Platform.OS === 'web') {
        const domNode = node as unknown as { focus?: () => void };
        if (typeof domNode.focus === 'function') domNode.focus();
      } else if (Platform.OS === 'ios') {
        const tag = findNodeHandle(node);
        if (tag !== null && tag !== undefined) AccessibilityInfo.setAccessibilityFocus(tag);
      } else {
        announce(messageFocusAnnouncement(items[focusIndex], focusIndex));
      }
    } catch {
      // Focus is best-effort: the announcement and status line still land.
    }
  }, [visibleCount, items]);

  const showMore = useCallback(() => {
    const next = Math.min(items.length, visibleCount + MESSAGE_LIMIT);
    focusIndexRef.current = visibleCount;
    setPages((page) => page + 1);
    announce(`Showing ${formatInteger(next)} of ${formatInteger(items.length)} messages`);
  }, [items.length, visibleCount]);

  const nextCount = Math.min(MESSAGE_LIMIT, hidden);

  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text variant="overline" tone="tertiary">
        {`Messages · ${formatInteger(items.length)}`}
      </Text>
      {shown.map((message, i) => (
        <MessageItem key={i} index={i} message={message} ref={itemRefCallbacks[i]} />
      ))}
      {hidden > 0 ? (
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" tone="warning">
            {`Showing the first ${formatInteger(shown.length)} of ${formatInteger(items.length)} messages. Show more to page through the rest here, or open them on the OpenRouter logs page for this request.`}
          </Text>
          <Button
            label={`Show more messages (${formatInteger(nextCount)} more)`}
            variant="secondary"
            onPress={showMore}
            testID="show-more-messages"
            accessibilityHint={`Shows the next ${formatInteger(nextCount)} ${
              nextCount === 1 ? 'message' : 'messages'
            }`}
          />
          <InlineLink
            role="link"
            label="Open the OpenRouter logs page for the remaining messages"
            accessibilityHint="Opens openrouter.ai in your browser"
            onPress={openLogsPage}
          />
        </View>
      ) : pages > 1 ? (
        <Text variant="caption" tone="tertiary">
          {`All ${formatInteger(items.length)} messages shown.`}
        </Text>
      ) : null}
    </View>
  );
});

/* ----------------------------------------------------------------- loading -- */

function RequestSkeleton() {
  const theme = useTheme();
  const { fontScale } = useWindowDimensions();
  // Skeleton heights are fontScale-scaled token line heights: RN scales a
  // real Text's line box with Dynamic Type but never a dp style value, so a
  // raw dp height matches the settled text only at 1x (the same rule as
  // `useScaledLineHeight` in ui/States and the activity skeleton). Each
  // text block takes the line box of the variant it stands in for —
  // overline label, bodyStrong model/verdict lines, caption
  // timestamps/notes, the display money hero, body field rows, mono id —
  // while control chrome (chip pills, the 44pt icon button, the copy
  // button) keeps its fixed control height (the `SkeletonList` avatar
  // precedent: non-text blocks do not scale).
  const scaledLineHeight = (lineHeight: number) =>
    lineHeight * (Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1);
  // Mirrors the populated geometry (#1): overline + two-line model, chips,
  // verdict, timestamp/freshness, money + caption, divider, 44pt id row and
  // the full-width copy button, then label/value/note triplets per section.
  // SectionHeaders stay OUTSIDE the pulse (#5, mirroring OverviewSkeleton):
  // a labelled pulse groups its descendants into one stop and swallows
  // descendant headings, so the hero's labelled pulse wraps only the hero
  // Surface, and each section's settled SectionHeader stands above its
  // bars in the order GenerationBody renders them. Exactly one pulse
  // animates the whole skeleton: the hero's. The section bars are static
  // `Skeleton` blocks (plain by construction outside a pulse) rather than
  // six more silent pulses — seven concurrent infinite opacity loops
  // recompositing full-width surfaces was pure frame budget burned on
  // placeholders on a low-end phone. (A context-sharing `SkeletonPulse`
  // in States.tsx — nested pulses joining one parent animation without
  // hiding accessible descendants — would let the section bars pulse
  // together again; until then one animation is the honest count.)
  const sections: { title: string; fields: number }[] = [
    { title: 'Stored content', fields: 2 },
    { title: 'Provider waterfall', fields: 3 },
    { title: 'Cost', fields: 4 },
    { title: 'Tokens', fields: 3 },
    { title: 'Performance', fields: 4 },
    { title: 'Routing', fields: 3 },
  ];
  return (
    <Section gap={theme.spacing.xl}>
      <SkeletonPulse>
        <Surface level="base" padding={theme.spacing.lg}>
          <Skeleton width="18%" height={scaledLineHeight(theme.type.overline.lineHeight)} />
          <Skeleton
            width="85%"
            height={scaledLineHeight(theme.type.bodyStrong.lineHeight)}
            style={{ marginTop: theme.spacing.xs }}
          />
          <Skeleton
            width="62%"
            height={scaledLineHeight(theme.type.bodyStrong.lineHeight)}
            style={{ marginTop: 4 }}
          />
          <View style={styles.skeletonChips}>
            <Skeleton width={96} height={22} radius={theme.radius.pill} />
            <Skeleton width={64} height={22} radius={theme.radius.pill} />
            <Skeleton width={78} height={22} radius={theme.radius.pill} />
          </View>
          <Skeleton
            width="55%"
            height={scaledLineHeight(theme.type.bodyStrong.lineHeight)}
            style={{ marginTop: theme.spacing.md }}
          />
          <Skeleton
            width="45%"
            height={scaledLineHeight(theme.type.caption.lineHeight)}
            style={{ marginTop: theme.spacing.md }}
          />
          <Skeleton
            width="35%"
            height={scaledLineHeight(theme.type.caption.lineHeight)}
            style={{ marginTop: 4 }}
          />
          <Skeleton
            width="42%"
            height={scaledLineHeight(theme.type.display.lineHeight)}
            style={{ marginTop: theme.spacing.xl }}
          />
          <Skeleton
            width="55%"
            height={scaledLineHeight(theme.type.caption.lineHeight)}
            style={{ marginTop: theme.spacing.sm }}
          />
          <Skeleton width="100%" height={theme.hairline} style={{ marginTop: theme.spacing.lg }} />
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              marginTop: theme.spacing.md,
              gap: theme.spacing.sm,
            }}
          >
            <Skeleton width="68%" height={scaledLineHeight(theme.type.mono.lineHeight)} />
            <Skeleton width={44} height={44} radius={theme.radius.md} />
          </View>
          <Skeleton
            width="100%"
            height={48}
            radius={theme.radius.md}
            style={{ marginTop: theme.spacing.md }}
          />
        </Surface>
      </SkeletonPulse>
      {sections.map((section) => (
        <View key={section.title} style={{ gap: theme.spacing.md }}>
          <SectionHeader title={section.title} />
          <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
            {Array.from({ length: section.fields }, (_, j) => (
              <View key={j} style={{ gap: 4 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
                  <Skeleton width="38%" height={scaledLineHeight(theme.type.body.lineHeight)} />
                  <Skeleton width="22%" height={scaledLineHeight(theme.type.body.lineHeight)} />
                </View>
                <Skeleton width="80%" height={scaledLineHeight(theme.type.caption.lineHeight)} />
              </View>
            ))}
          </Surface>
        </View>
      ))}
    </Section>
  );
}

/* ------------------------------------------------------------------- error -- */

function GenerationErrorCard({
  error,
  onRetry,
  busy = false,
  paused = false,
}: {
  error: ApiError;
  onRetry: () => void;
  busy?: boolean;
  paused?: boolean;
}) {
  const router = useRouter();
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();

  // The three EmptyState branches below carry only a header-role title —
  // no live region — and this card mounts asynchronously in place of the
  // RequestSkeleton, so announce the settled verdict on the
  // pending->settled edge instead of leaving a focused "Loading" pulse to
  // unmount into silence (the sibling ErrorState announces its message).
  const cardCopy =
    error.kind === 'not_found'
      ? {
          title: 'That request was not found',
          body: 'OpenRouter returned nothing for this id with this key. Check the id was copied exactly; a request made under a different key or account may not be visible here.',
        }
      : error.kind === 'unauthorized'
        ? {
            title: 'This key cannot read the request',
            body: 'OpenRouter rejected the credential for this generation. Connect a key it accepts and try again.',
          }
        : error.kind === 'forbidden' || error.kind === 'forbidden_management_key'
          ? {
              title: 'This key cannot see this request',
              body: 'OpenRouter returned nothing for this id with this key. Check the id was copied exactly; a request made under a different key or account may not be visible here.',
            }
          : null;
  const announceCopy = cardCopy ? `${cardCopy.title}. ${cardCopy.body}` : null;
  // Focus/active-gated WITHOUT advancing any ref while inactive (#15, the
  // ErrorState/PartialNotice pattern): a card mounting blurred must speak
  // exactly once on return to the focused tab, not over it — the gate in
  // the deps re-runs the effect on the return transition.
  useEffect(() => {
    if (!tabFocused || !appActive) return;
    if (announceCopy) announce(announceCopy);
  }, [announceCopy, tabFocused, appActive]);
  // Generic branch (#14/#13): `ErrorState` seeds its announcement with the
  // mount message, so an error that mounts already-settled — replacing the
  // skeleton — is never announced natively. Announce it once on mount here
  // (native only; on web the role=alert block announces on insertion, so
  // `announce()` there would double-speak). The guard is keyed by error
  // kind, not a one-shot boolean: a card that mounted for a 404
  // (EmptyState, announced via `announceCopy` above) and whose retry fails
  // with a 500 swaps branches in the same card instance — the fresh
  // `ErrorState` mount seeds silent again, so the kind change must re-arm
  // exactly one announcement. Staying within one kind keeps the guard:
  // a later message change is announced by the mounted `ErrorState`
  // itself, and re-announcing here would double-speak it.
  const mountAnnouncedKindRef = React.useRef<string | null>(null);
  useEffect(() => {
    // Gated on focus/active WITHOUT advancing the ref while inactive
    // (#15): a kind change made blurred must still announce exactly once
    // on return, so the ref stays at its last-seen value until then.
    if (!tabFocused || !appActive) return;
    if (announceCopy) {
      mountAnnouncedKindRef.current = error.kind;
      return;
    }
    if (Platform.OS === 'web') return;
    // Offline excluded: the paused-waiting announcement already speaks that
    // state once, and this would stack a second "You are offline." over it.
    if (error.kind === 'offline') return;
    if (mountAnnouncedKindRef.current === error.kind) return;
    mountAnnouncedKindRef.current = error.kind;
    announce(error.message);
  }, [announceCopy, error.message, error.kind, tabFocused, appActive]);

  // Retry-After wait (#3): the EmptyState branches' plain Button has no
  // countdown of its own (the generic ErrorState branch below retires its
  // own wait), so disable the Retry here and retire the disabled state
  // with one wake at the deadline — a render-time `Date.now() < until`
  // boolean would freeze the Retry disabled until an unrelated re-render.
  const retryUntil = error.retryAfterUntil;
  const [retryWaitNow, setRetryWaitNow] = useState(() => Date.now());
  useEffect(() => {
    if (retryUntil === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = retryUntil - Date.now();
      if (remaining <= 0) {
        setRetryWaitNow(Date.now());
        return;
      }
      // Cap the sleep (`setTimeout` overflows past ~24.8 days) and let the
      // next wake recompute, exactly as Screen's own wake does.
      timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [retryUntil]);
  const retryWaiting = retryUntil !== undefined && retryAfterRemainingMs(error, retryWaitNow) > 0;

  // Stacked so the logs label plus Retry cannot overflow side by side at
  // large type: Retry (the live recovery — a fresh id can 404 transiently
  // under eventual consistency) above the logs exit.
  const retryLogsAction = (
    <View style={{ gap: 8 }}>
      <Button
        label="Retry"
        variant="primary"
        onPress={onRetry}
        loading={busy}
        disabled={paused || retryWaiting}
      />
      <Button label="Open your logs on openrouter.ai" variant="secondary" onPress={openLogsPage} />
    </View>
  );

  if (error.kind === 'not_found') {
    return (
      <EmptyState
        title="That request was not found"
        body="OpenRouter returned nothing for this id with this key. Check the id was copied exactly; a request made under a different key or account may not be visible here."
        action={retryLogsAction}
      />
    );
  }

  if (error.kind === 'unauthorized') {
    return (
      <EmptyState
        title="This key cannot read the request"
        body="OpenRouter rejected the credential for this generation. Connect a key it accepts and try again."
        action={
          <Button
            label="Connect a different key"
            variant="primary"
            onPress={() => router.push('/connect')}
          />
        }
      />
    );
  }

  if (error.kind === 'forbidden' || error.kind === 'forbidden_management_key') {
    // A 403 on `GET /generation` that is not about the credential class. The
    // shared `forbidden_management_key` remedy ("create a Management key")
    // would be false here — a regular inference key *can* read a generation,
    // just not one another key made. Both 403 kinds land here: the
    // management-hinted flavour is classified from the server message
    // alone (errors.ts) and says nothing about this route, which both key
    // classes can read (capabilities lists generation.detail for regular
    // and management keys).
    return (
      <EmptyState
        title="This key cannot see this request"
        body="OpenRouter returned nothing for this id with this key. Check the id was copied exactly; a request made under a different key or account may not be visible here."
        action={retryLogsAction}
      />
    );
  }

  return <ErrorState error={error} onRetry={onRetry} busy={busy} paused={paused} />;
}

/**
 * The checking+error branch, as a leaf owning the `isRevalidating`
 * subscription (#9): the root never reads it (every other branch ignores
 * it), so subscribing at the root re-rendered the whole screen on every
 * credential foreground probe. Here only this branch re-renders (the
 * activity CredentialCheckingError precedent). The pull control honours
 * the retained credential error's Retry-After wait via
 * `refreshDisabledUntil`, like the main Screen below.
 */
function GenerationCredentialChecking({
  error,
  title,
  onRetry,
}: {
  error: ApiError;
  title: string;
  onRetry: () => void;
}) {
  const verifying = useIsRevalidating();
  return (
    <Screen
      testID="generation-detail"
      onRefresh={onRetry}
      refreshTitle={undefined}
      refreshing={verifying}
      refreshDisabledUntil={error.retryAfterUntil}
    >
      <Stack.Screen options={{ title }} />
      <GenerationErrorCard error={error} onRetry={onRetry} busy={verifying} />
    </Screen>
  );
}

/**
 * Announces the credential-settle edge into `NoKeyState` (#15): the
 * skeleton's labelled pulse unmounts into a headline-only card with no
 * live region, so a cold open (or deep link) heard the pulse vanish and
 * got no verdict. Mounted already settled is silent (the ref seeds from
 * the mount value — there was no pulse to replace); the pending→settled
 * edge speaks headline+copy once, gated on tab focus + app-active
 * WITHOUT advancing the ref while inactive, so a settle made
 * blurred/backgrounded announces exactly once on return (the house
 * announcer pattern — activity's CredentialSettleAnnouncer). Mounted at
 * the same child position in the skeleton and NoKey branches so the
 * instance, and its ref, survives the settle flip. Renders nothing.
 */
function CredentialSettleAnnouncer({ pending, copy }: { pending: boolean; copy: string | null }) {
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const wasPendingRef = useRef(pending);
  useEffect(() => {
    if (!focused || !appActive) return;
    const wasPending = wasPendingRef.current;
    wasPendingRef.current = pending;
    if (wasPending && !pending && copy) announce(copy);
  }, [focused, appActive, pending, copy]);
  return null;
}

/* ------------------------------------------------------------------ screen -- */

export default function GenerationDetailScreen() {
  const theme = useTheme();
  const router = useRouter();

  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const rawId = Array.isArray(params.id) ? params.id[0] : params.id;
  const id = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null;
  const validId = validGenerationId(id);

  const allowed = useCan('generation.detail');
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialPending = useCredentialPending();
  const credentialError = useCredentialStore((s) => s.error);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const online = useIsOnline();
  const query = useGeneration(allowed ? validId : null);
  const rawGeneration = query.data ?? null;

  // Server id discipline (#2): an empty/mismatched `data.id` must not
  // disable the content query or swap which record's content is shown —
  // the validated server id wins, otherwise the route id stands. The
  // narrowed type is proven here, once: on the branch that renders the
  // body `validId` is non-null (the malformed-id gate above returns
  // first), so `serverId` is a real generation id and downstream
  // consumers can type `id` as `string` instead of re-checking it. A
  // record with neither a valid server id nor a valid route id yields no
  // generation here — the malformed-id EmptyState owns that case.
  const generation = useMemo<(Generation & { id: string }) | null>(() => {
    if (!rawGeneration) return null;
    const serverId = validGenerationId(rawGeneration.id) ?? validId;
    if (!serverId) return null;
    // Unchanged id: return the query's own object so its identity survives
    // re-renders — a fresh spread every time busted the header memo on
    // every background refetch for no data difference.
    return serverId !== rawGeneration.id
      ? { ...rawGeneration, id: serverId }
      : (rawGeneration as Generation & { id: string });
  }, [rawGeneration, validId]);

  // Stored content is lifted to the screen (keyed by the route id, enabled
  // once the generation itself exists) so the header can state the verdict
  // up front and pull-to-refresh can fan out to both queries — the gesture
  // used to refetch only the generation record while the content spinner
  // had already dismissed.
  const contentQuery = useGenerationContent(generation?.id ?? (allowed ? validId : null));

  // A retry tapped offline pauses instead of failing: say the wait out loud
  // once (native) so the stale error is not left standing as the verdict.
  useAnnouncePausedWaiting(query.fetchStatus, query.isPending || query.isError);

  const { refetch: refetchContent } = contentQuery;
  const onRefetchContent = useCallback(() => {
    void refetchContent();
  }, [refetchContent]);
  // One recovery gesture refetches BOTH queries, unconditionally. The
  // content query is enabled from mount in parallel with the generation
  // (keyed by the route id), so both can settle into the same
  // eventual-consistency 404; a retry that refetched only the generation
  // resurrected the record over a mount-time "Not logged" verdict that
  // never re-asked. The pull gate used to read `generation` at gesture
  // time — pre-recovery null — and silently dropped the content refetch.
  const refetchBoth = useCallback(() => {
    // In-handler Retry-After gate (#3): `refreshDisabledUntil` below
    // disables the pull control, but iOS strips `RefreshControl.enabled`
    // and every hand-rolled Retry funnels through here — refuse while
    // either read is inside its server-named wait instead of re-hammering
    // a 429 (which can extend the lockout).
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) return;
    if (contentQuery.error && retryAfterRemainingMs(toApiError(contentQuery.error)) > 0) return;
    void Promise.allSettled([query.refetch(), contentQuery.refetch()]);
  }, [query, contentQuery]);
  const contentError = useMemo(
    () => (contentQuery.isError ? toApiError(contentQuery.error) : null),
    [contentQuery.isError, contentQuery.error]
  );
  const freshnessError = useMemo(
    () => (query.isError ? toApiError(query.error) : null),
    [query.isError, query.error]
  );
  // The later of the two reads' Retry-After deadlines (#3): the main
  // Screen's pull control disables until the last wait retires itself
  // (Screen's own wake), `undefined` when neither read named a wait.
  const refreshDisabledUntil = useMemo(() => {
    const later = Math.max(
      freshnessError?.retryAfterUntil ?? 0,
      contentError?.retryAfterUntil ?? 0
    );
    return later > 0 ? later : undefined;
  }, [freshnessError, contentError]);

  const title = generation ? text(generation.model, 'Request') : 'Request';

  // Credential branching (#7), mirroring keys/members: `checking` with a
  // retained error is a settled retryable state, a bare check is pending,
  // and only a settled disconnected/invalid reaches the connect copy.
  if (!allowed && credentialStatus === 'checking' && credentialError) {
    return (
      <GenerationCredentialChecking
        error={credentialError}
        title={title}
        onRetry={() => void verifyCredential()}
      />
    );
  }

  if (!allowed && (credentialPending || credentialStatus === 'checking')) {
    return (
      <Screen testID="generation-detail">
        <Stack.Screen options={{ title }} />
        <CredentialSettleAnnouncer pending copy={null} />
        <RequestSkeleton />
      </Screen>
    );
  }

  if (!allowed) {
    const invalid = credentialStatus === 'invalid';
    const noKeyHeadline = invalid ? NO_KEY_HEADLINES.invalid : NO_KEY_HEADLINES.disconnected;
    const noKeyCopy = invalid
      ? 'OpenRouter did not accept the stored key. Connect a different key to read this request.'
      : 'Connect a key to read a request. Generation details are per-request data, readable with the key that made the request; a different key may not see this one.';
    return (
      <Screen testID="generation-detail">
        <Stack.Screen options={{ title }} />
        <CredentialSettleAnnouncer pending={false} copy={`${noKeyHeadline}. ${noKeyCopy}`} />
        <NoKeyState
          headline={noKeyHeadline}
          copy={noKeyCopy}
          primaryAction={
            <Button label="Connect a key" block onPress={() => router.push('/connect')} />
          }
        />
      </Screen>
    );
  }

  if (id && !validId) {
    return (
      <Screen testID="generation-detail">
        <Stack.Screen options={{ title: 'Request' }} />
        <EmptyState
          title="That is not a generation id"
          body={`A generation id starts with gen- followed by letters, digits, - or _ (max ${GENERATION_ID_MAX_LENGTH} characters). Paste the id exactly as it appears in the response header or Logs dashboard.`}
          action={
            <Button
              label="Back to Activity"
              variant="secondary"
              onPress={() => {
                if (router.canGoBack()) router.back();
                else router.replace('/activity');
              }}
            />
          }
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
            <Button label="Read the generation docs" variant="secondary" onPress={openDocsPage} />
          }
        />
      </Screen>
    );
  }

  // The record-level paused wait: no generation on screen and no offline
  // verdict card already saying it (#1) — one screen, one verdict. Drives
  // both the pre-mounted live region's fill and the visible caption below.
  const showRecordWaiting =
    query.fetchStatus === 'paused' &&
    generation === null &&
    !isOfflinePending(query.isPending, query.fetchStatus, online);

  return (
    <Screen
      testID="generation-detail"
      onRefresh={refetchBoth}
      refreshDisabledUntil={refreshDisabledUntil}
      refreshTitle={query.dataUpdatedAt > 0 ? formatLastUpdated(query.dataUpdatedAt) : undefined}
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
          onRetry={refetchBoth}
          busy={query.isFetching}
          paused={query.fetchStatus === 'paused'}
        />
      ) : query.isPending ? (
        <RequestSkeleton />
      ) : null}

      {query.isError && generation === null ? (
        <GenerationErrorCard
          error={toApiError(query.error)}
          onRetry={refetchBoth}
          busy={query.isFetching}
          paused={query.fetchStatus === 'paused'}
        />
      ) : null}

      {/* Pre-mounted empty polite live region, web only (the TextField
          pattern): a region that mounts already containing text stays
          silent, so it stands empty from mount and is filled on the
          transition into the paused wait. Native speaks through
          `useAnnouncePausedWaiting` instead — rendering this region on
          native too would give the one transition two speech mechanisms
          (live-region announcement plus `announceForAccessibility`).
          The visible caption carries no live region of its own. */}
      {Platform.OS === 'web' ? (
        <Text
          accessibilityLiveRegion="polite"
          testID="generation-record-waiting-live-region"
          style={styles.srOnly}
        >
          {showRecordWaiting ? WAITING_FOR_CONNECTION : ''}
        </Text>
      ) : null}
      {showRecordWaiting ? (
        <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.md }}>
          {WAITING_FOR_CONNECTION}
        </Text>
      ) : null}

      {generation ? (
        <GenerationBody
          generation={generation}
          contentData={contentQuery.data}
          contentIsPending={contentQuery.isPending}
          contentIsError={contentQuery.isError}
          contentError={contentError}
          contentFetchStatus={contentQuery.fetchStatus}
          contentIsFetching={contentQuery.isFetching}
          onRefetchContent={onRefetchContent}
          freshnessTimestamp={query.dataUpdatedAt || null}
          freshnessError={freshnessError}
          recordIsError={query.isError}
          recordFetchStatus={query.fetchStatus}
          recordIsFetching={query.isFetching}
          onRefetchRecord={refetchBoth}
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
type HeaderVerdict = { text: string; tone: 'warning' | 'secondary'; icon: 'warning' | 'info' };

function headerVerdict(
  data: GenerationContent | undefined,
  isPending: boolean,
  isError: boolean,
  errorApi: ApiError | null,
  offlinePending = false
): HeaderVerdict | null {
  // Offline verdict only when nothing is retained: claiming "unread" over a
  // payload that is on screen below contradicts it (#1).
  if (offlinePending && data === undefined) {
    return { text: 'Content unread — you are offline', tone: 'warning', icon: 'warning' };
  }
  const error = data?.error;
  if (error) {
    const attempts = (error.previous_errors?.length ?? 0) + 1;
    return {
      text: `Failed after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} — see error`,
      tone: 'warning',
      icon: 'warning',
    };
  }

  if (data === undefined && isError && errorApi !== null && isContentUnavailable(errorApi)) {
    return {
      text: 'Content not logged — I/O logging was off',
      tone: 'secondary',
      icon: 'info',
    };
  }

  if (isNothingStored(data, isPending, isError)) {
    return { text: 'No content stored for this request', tone: 'secondary', icon: 'info' };
  }

  return null;
}

/**
 * Verdict interning (#7): `headerVerdict` builds a fresh object per call,
 * and the memo feeding the header re-runs on online/fetch-status flips —
 * so an identical verdict (same text/tone/icon) arrived as a new identity
 * and busted the header memo, re-rendering the whole card for a flap that
 * changed nothing on screen. Intern by value: equal verdicts are the same
 * object. The cache is keyed by the full visible/spoken content and holds
 * at most a handful of distinct verdicts a screen can produce.
 */
const verdictCache = new Map<string, HeaderVerdict>();
function internVerdict(verdict: HeaderVerdict | null): HeaderVerdict | null {
  if (verdict === null) return null;
  const key = `${verdict.tone}|${verdict.icon}|${verdict.text}`;
  const cached = verdictCache.get(key);
  if (cached) return cached;
  verdictCache.set(key, verdict);
  return verdict;
}

/** Bounded wait for the deferred reveal if `transitionEnd` never fires. */
const HEAVY_REVEAL_TIMEOUT_MS = 1000;

/** Bounded wait for the screen-capture engage before settling as unavailable. */
const CAPTURE_SETTLE_TIMEOUT_MS = 2500;

interface TransitionEndNavigationLike {
  addListener?: (event: 'transitionEnd', handler: () => void) => () => void;
}

/**
 * Reveal the heavy below-fold payload — the stored-content section and the
 * waterfall overflow beyond its first rows — only once the navigation
 * transition has ended, so mounting hundreds of message cards never competes
 * with the push animation on a low-end Android. The header card renders
 * immediately; the cheap below-fold sections (cost, tokens, performance,
 * routing) wait for this same race in `GenerationBody` behind skeleton
 * placeholders (#2) — cheap per-section, but ~350 native views in aggregate
 * on a cache-hit push. With no transition running (deep link) the
 * `InteractionManager` arm fires on the next drain, so they appear within
 * a frame or two rather than after the 1000ms bound.
 *
 * `transitionEnd` is raced against `InteractionManager` (which itself waits
 * for the transition's interactions to drain) and a bounded timeout, because
 * a screen that mounts already-focused — deep link, web, a restored stack —
 * may never emit `transitionEnd` at all; the fallback guarantees the payload
 * still appears. The navigation shape is feature-detected like the
 * `beforeRemove` guards elsewhere: the screen-test router stub has no
 * `useNavigation`, and the fallback alone must carry those renders.
 *
 * The reveal is also focus/foreground-gated: a bare 1s timer firing while
 * the user has pressed Home (or covered this stack screen) would run the
 * bounded-JSON walk and mount dozens of selectable cards for nobody,
 * spending battery and JS time against the next foreground frame. A
 * reveal that fires while unfocused/backgrounded is deferred, not
 * dropped — a pending flag flushes it the moment focus and foreground
 * return (and an effect cleanup on blur re-arms the race, so the timer
 * simply restarts on refocus).
 */
function useHeavyContentReady(): boolean {
  const navigation = useNavigation?.() as unknown as TransitionEndNavigationLike | null | undefined;
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const [ready, setReady] = useState(false);
  const focusedRef = useRef(focused);
  const appActiveRef = useRef(appActive);
  useEffect(() => {
    focusedRef.current = focused;
    appActiveRef.current = appActive;
  }, [focused, appActive]);
  const pendingRef = useRef(false);
  useEffect(() => {
    if (ready) return;
    if (pendingRef.current && focused && appActive) {
      pendingRef.current = false;
      setReady(true);
      return;
    }
    if (!focused || !appActive) return;
    let settled = false;
    const reveal = () => {
      if (settled) return;
      if (!focusedRef.current || !appActiveRef.current) {
        pendingRef.current = true;
        return;
      }
      settled = true;
      setReady(true);
    };
    const unsubscribe = navigation?.addListener?.('transitionEnd', reveal);
    const handle = InteractionManager.runAfterInteractions(reveal);
    const timer = setTimeout(reveal, HEAVY_REVEAL_TIMEOUT_MS);
    return () => {
      settled = true;
      unsubscribe?.();
      handle.cancel();
      clearTimeout(timer);
    };
  }, [navigation, ready, focused, appActive]);
  return ready;
}

/**
 * Announce the transition into the offline-paused waiting state, once.
 * Seeded so a read that mounts already paused counts as the transition (the
 * waiting line is new information then, too). Native only: on web the
 * pre-mounted srOnly polite regions beside the visible captions fill on
 * the same transition and speak there, while `announce()` writes the web
 * singleton aria-live region — running both would double-speak the one
 * sentence (the house rule: one speech mechanism per platform).
 */
/**
 * Module-level dedupe for the paused-waiting announcement: this hook is
 * mounted twice on the generation screen (the generation query at screen
 * level, the content query inside ContentSection), and when both pause
 * together each instance saw its own fetching->paused edge and announced
 * the identical line back-to-back — TalkBack/VoiceOver queue it twice or
 * truncate the first. One shared last-message + timestamp suppresses an
 * identical announcement inside a short window, whichever instance wins.
 */
let lastPausedWaitingMessage: string | null = null;
let lastPausedWaitingAt = 0;
const PAUSED_WAITING_DEDUPE_MS = 1500;

function useAnnouncePausedWaiting(
  fetchStatus: 'fetching' | 'paused' | 'idle',
  active: boolean
): void {
  const prevRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = fetchStatus;
    if (active && prev !== 'paused' && fetchStatus === 'paused') {
      // Web speaks through the pre-mounted polite regions beside the
      // waiting captions; `announce()` there would write the singleton
      // live region a second time for the identical sentence.
      if (Platform.OS === 'web') return;
      const now = Date.now();
      if (
        lastPausedWaitingMessage === WAITING_FOR_CONNECTION &&
        now - lastPausedWaitingAt < PAUSED_WAITING_DEDUPE_MS
      ) {
        return;
      }
      lastPausedWaitingMessage = WAITING_FOR_CONNECTION;
      lastPausedWaitingAt = now;
      announce(WAITING_FOR_CONNECTION);
    }
  }, [fetchStatus, active]);
}

/**
 * Header card, owning its copy-confirmation state locally (#13): a copied
 * flip (and its 2.2s revert) re-renders only this card, not every section
 * below it. The clipboard registration itself is unconditional on a
 * successful write (#20) — only the setState/announce/timer tail is
 * mount-guarded, because the registry is module-level and safe unmounted.
 */
const GenerationHeader = memo(function GenerationHeader({
  g,
  verdict,
  freshnessTimestamp,
  freshnessError,
  captureFailed,
}: {
  g: Generation & { id: string };
  verdict: HeaderVerdict | null;
  freshnessTimestamp: number | null;
  freshnessError: ApiError | null;
  captureFailed: boolean;
}) {
  const theme = useTheme();
  const { fontScale } = useWindowDimensions();
  const [copied, setCopied] = useState(false);
  const [idCopied, setIdCopied] = useState(false);
  // Visible copy-failure state (#16), mirroring MoneyDisplay: a refused
  // clipboard write must change something a sighted user can see, not only
  // announce — otherwise the unchanged label reads as success and the user
  // pastes whatever the clipboard already held.
  const [copyFailed, setCopyFailed] = useState(false);
  const [idCopyFailed, setIdCopyFailed] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyFailedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idCopyFailedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      if (idCopiedTimer.current) clearTimeout(idCopiedTimer.current);
      if (copyFailedTimer.current) clearTimeout(copyFailedTimer.current);
      if (idCopyFailedTimer.current) clearTimeout(idCopyFailedTimer.current);
    },
    []
  );

  const onCopy = useCallback(() => {
    const summary = buildDebugSummary(g);
    // Credential-epoch guard (the MoneyDisplay pattern): the write is
    // async and can land after a disconnect/wipe already swept and
    // reported clean. Registration stays unconditional — the text *is*
    // on the clipboard — but an epoch change during the flight clears
    // the just-written copy immediately instead of arming a fresh
    // minute of coverage under the new account.
    const pressEpoch = useCredentialStore.getState().epoch;
    void Clipboard.setStringAsync(summary)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        rememberCopiedText(summary, { persistComparator: false });
        if (useCredentialStore.getState().epoch !== pressEpoch) {
          void clearCopiedSecretNow();
          return;
        }
        if (!mountedRef.current) return;
        setCopyFailed(false);
        setCopied(true);
        void haptics.success();
        announce(`Debug summary copied — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`);
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        copiedTimer.current = setTimeout(() => setCopied(false), 2200);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        if (useCredentialStore.getState().epoch !== pressEpoch) return;
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        setCopied(false);
        setCopyFailed(true);
        void haptics.warning();
        announce('Copy failed — the clipboard refused the copy');
        if (copyFailedTimer.current) clearTimeout(copyFailedTimer.current);
        copyFailedTimer.current = setTimeout(() => setCopyFailed(false), 2200);
      });
  }, [g]);

  const onCopyId = useCallback(() => {
    // Same credential-epoch guard as `onCopy` above.
    const pressEpoch = useCredentialStore.getState().epoch;
    void Clipboard.setStringAsync(g.id)
      .then((written) => {
        if (written === false) throw new Error('the clipboard refused the write');
        rememberCopiedText(g.id, { persistComparator: false });
        if (useCredentialStore.getState().epoch !== pressEpoch) {
          void clearCopiedSecretNow();
          return;
        }
        if (!mountedRef.current) return;
        setIdCopyFailed(false);
        setIdCopied(true);
        announce(`Generation ID copied — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`);
        if (idCopiedTimer.current) clearTimeout(idCopiedTimer.current);
        idCopiedTimer.current = setTimeout(() => setIdCopied(false), 2200);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        if (useCredentialStore.getState().epoch !== pressEpoch) return;
        if (idCopiedTimer.current) clearTimeout(idCopiedTimer.current);
        setIdCopied(false);
        setIdCopyFailed(true);
        void haptics.warning();
        announce('Copy failed — the clipboard refused the copy');
        if (idCopyFailedTimer.current) clearTimeout(idCopyFailedTimer.current);
        idCopyFailedTimer.current = setTimeout(() => setIdCopyFailed(false), 2200);
      });
  }, [g]);

  const createdMs = g.created_at ? new Date(g.created_at).getTime() : null;
  // `Date.parse` leniency rolls impossible calendar strings ('2026-02-31…',
  // trailing junk) to a neighbouring instant with a finite time, while
  // `formatTimestamp` rightfully refuses them as '—' — gating only on
  // finiteness paired a bare dash with a fabricated "months ago" age. The
  // shared impossible-prefix guard owns that call.
  const validCreated =
    createdMs !== null &&
    Number.isFinite(createdMs) &&
    !(g.created_at && hasImpossibleCalendarPrefix(g.created_at))
      ? createdMs
      : null;

  // The provider chip takes the accent treatment only for a provider
  // OpenRouter actually reported: an absent provider rendered as the
  // loudest chip on the card asserted a brand fact the record does not
  // contain (#0). The fallback label stays; the tone goes neutral.
  const providerName = text(g.provider_name, '');

  return (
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
      <Text variant="mono" tone="primary" selectable style={{ marginTop: theme.spacing.xs }}>
        {text(g.model, 'Model not reported')}
      </Text>

      <View
        style={styles.chips}
        accessible
        accessibilityLabel={[
          text(g.provider_name, 'Provider not reported'),
          g.is_byok ? 'BYOK' : null,
          g.streamed ? 'Streamed' : null,
          g.cancelled ? 'Cancelled' : null,
          g.service_tier ? `Tier ${text(g.service_tier)}` : null,
          g.router ? `Router ${text(g.router)}` : null,
        ]
          .filter(Boolean)
          .join(', ')}
      >
        <Chip
          label={providerName !== '' ? providerName : 'Provider not reported'}
          tone={providerName !== '' ? 'accent' : 'neutral'}
        />
        {g.is_byok ? <Chip label="BYOK" tone="info" /> : null}
        {g.streamed ? <Chip label="Streamed" /> : null}
        {g.cancelled ? <Chip label="Cancelled" tone="warning" /> : null}
        {g.service_tier ? <Chip label={`Tier: ${text(g.service_tier)}`} /> : null}
        {g.router ? <Chip label={`Router: ${text(g.router)}`} /> : null}
      </View>

      {verdict ? (
        <View style={[styles.verdictRow, { marginTop: theme.spacing.md, gap: theme.spacing.xs }]}>
          {/* Top-aligned against the first line, offset by half the scaled
              leading excess so the 16pt icon sits on the first text line
              even when the verdict wraps at large Dynamic Type. */}
          <Icon
            name={verdict.icon}
            size={16}
            tone={verdict.tone}
            style={{
              paddingTop: Math.max(0, (theme.type.bodyStrong.lineHeight * fontScale - 16) / 2),
            }}
          />
          <Text variant="bodyStrong" tone={verdict.tone} style={styles.verdictText}>
            {verdict.text}
          </Text>
        </View>
      ) : null}

      <View style={{ marginTop: theme.spacing.md, gap: theme.spacing.xxs }}>
        <Text variant="caption" tone="tertiary">
          {validCreated !== null
            ? `${formatTimestamp(g.created_at)} · ${formatRelative(validCreated)}`
            : NOT_REPORTED}
        </Text>
        <FreshnessNote timestamp={freshnessTimestamp} suffix="" error={freshnessError} />
        {captureFailed ? (
          <Text variant="caption" tone="warning" accessibilityLiveRegion="polite">
            {CAPTURE_UNAVAILABLE}
          </Text>
        ) : null}
      </View>

      <View style={{ marginTop: verdict ? theme.spacing.lg : theme.spacing.xl }}>
        {g.total_cost === null || g.total_cost === undefined ? (
          <View>
            <Text variant="callout" tone="secondary">
              Not reported
            </Text>
            <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
              Charged to your account · USD
            </Text>
          </View>
        ) : (
          <MoneyDisplay amount={g.total_cost} caption="Charged to your account · USD" />
        )}
      </View>

      <View style={{ marginTop: theme.spacing.md }}>
        <Divider />
      </View>
      <View style={[styles.idRow, { marginTop: theme.spacing.md, gap: theme.spacing.sm }]}>
        <Text variant="mono" tone="secondary" style={styles.generationId}>
          {g.id}
        </Text>
        <IconButton
          label={
            idCopyFailed
              ? 'Copy generation ID. Copy failed'
              : idCopied
                ? 'Copy generation ID. Copied'
                : 'Copy generation ID'
          }
          testID="copy-generation-id"
          onPress={onCopyId}
          accessibilityHint={`Copies the generation ID — ${CLIPBOARD_AUTO_CLEAR_CLAIM}.`}
        >
          <Icon
            name={idCopyFailed ? 'warning' : idCopied ? 'check' : 'copy'}
            size={20}
            tone={idCopyFailed ? 'warning' : idCopied ? 'success' : 'secondary'}
          />
        </IconButton>
      </View>

      <View style={{ marginTop: theme.spacing.md }}>
        <Button
          label={copyFailed ? 'Copy failed' : copied ? 'Copied' : 'Copy debug summary'}
          accessibilityLabel={
            copyFailed
              ? 'Copy debug summary. Copy failed'
              : copied
                ? 'Copy debug summary. Debug summary copied'
                : 'Copy debug summary'
          }
          variant="primary"
          leading={
            copyFailed ? (
              <Icon name="warning" size={16} tone="onAccent" />
            ) : copied ? (
              <Icon name="check" size={16} tone="onAccent" />
            ) : undefined
          }
          onPress={onCopy}
          testID="copy-debug-summary"
          accessibilityHint={`Copies ids, costs, token counts, routing and timings of this request as plain text (no stored content, external user id, user agent or referer); ${CLIPBOARD_AUTO_CLEAR_CLAIM}.`}
        />
      </View>
    </Surface>
  );
});

/**
 * Error-section settle skeleton (#1): owns its own `useWindowDimensions`
 * so the fontScale subscription lives in this leaf instead of
 * `GenerationBody` — a dimension flip re-renders this placeholder, not
 * every section below the header. Memoized on no props (it never takes
 * any): renders once per mount.
 */
const ErrorSettleSkeleton = memo(function ErrorSettleSkeleton() {
  const theme = useTheme();
  const { fontScale } = useWindowDimensions();
  const scaled = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <SkeletonPulse>
        <Skeleton width="40%" height={theme.type.overline.lineHeight * scaled} />
        <Skeleton
          width="100%"
          height={theme.type.bodyStrong.lineHeight * scaled * 2}
          style={{ marginTop: theme.spacing.md }}
        />
      </SkeletonPulse>
    </Surface>
  );
});

/**
 * Below-fold section placeholder (#2): the settled `SectionHeader` stands
 * in its final position over static skeleton bars (the RequestSkeleton
 * rule — one pulse animates the first-load skeleton, these bars stay
 * plain) while the cheap sections wait out the navigation transition.
 * Owns its dimension subscription for the same reason as above.
 */
const BelowFoldPlaceholder = memo(function BelowFoldPlaceholder({ title }: { title: string }) {
  const theme = useTheme();
  const { fontScale } = useWindowDimensions();
  const scaled = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return (
    <View>
      <SectionHeader title={title} />
      <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
        {Array.from({ length: 3 }, (_, i) => (
          <View key={i} style={{ gap: 4 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
              <Skeleton width="38%" height={theme.type.body.lineHeight * scaled} />
              <Skeleton width="22%" height={theme.type.body.lineHeight * scaled} />
            </View>
            <Skeleton width="80%" height={theme.type.caption.lineHeight * scaled} />
          </View>
        ))}
      </Surface>
    </View>
  );
});

function GenerationBody({
  generation: g,
  contentData,
  contentIsPending,
  contentIsError,
  contentError,
  contentFetchStatus,
  contentIsFetching,
  onRefetchContent,
  freshnessTimestamp,
  freshnessError,
  recordIsError,
  recordFetchStatus,
  recordIsFetching,
  onRefetchRecord,
}: {
  generation: Generation & { id: string };
  contentData: GenerationContent | undefined;
  contentIsPending: boolean;
  contentIsError: boolean;
  contentError: ApiError | null;
  contentFetchStatus: 'fetching' | 'paused' | 'idle';
  contentIsFetching: boolean;
  onRefetchContent: () => void;
  freshnessTimestamp: number | null;
  freshnessError: ApiError | null;
  /** The generation record's own refresh failed over retained data (#13). */
  recordIsError: boolean;
  recordFetchStatus: 'fetching' | 'paused' | 'idle';
  recordIsFetching: boolean;
  onRefetchRecord: () => void;
}) {
  const theme = useTheme();
  // No `useWindowDimensions` here (#1): the two skeletons that need
  // fontScale are leaf components above owning the subscription, so a
  // dimension flip no longer re-executes this body (and, with the
  // sections memoized below, re-renders nothing but the placeholders).
  const online = useIsOnline();
  const heavyReady = useHeavyContentReady();
  // Ref-counted shared guard (#18): engage through the root counter so this
  // screen's release can never clear FLAG_SECURE under a stacked secret
  // surface still holding its own, and vice versa. Sensitive payloads
  // (stored content, the error section) wait for the engagement to settle —
  // engaged, or failed with the warning shown — instead of painting during
  // the flight.
  const [captureBlockedState, setCaptureBlockedState] = useState<boolean | null>(null);
  const sensitiveVisible = Boolean(
    contentData &&
    ((contentData.input !== null && contentData.input !== undefined) ||
      contentData.output?.completion ||
      contentData.output?.reasoning ||
      contentData.error)
  );
  // Adjust-state reset: a fresh sensitive payload re-arms the gate without
  // an effect-time setState.
  const [prevSensitiveVisible, setPrevSensitiveVisible] = useState(sensitiveVisible);
  if (prevSensitiveVisible !== sensitiveVisible) {
    setPrevSensitiveVisible(sensitiveVisible);
    setCaptureBlockedState(null);
  }
  useEffect(() => {
    if (!sensitiveVisible) return;
    let release: (() => void) | null = null;
    let cancelled = false;
    let timedOut = false;
    // Deadline the engage: the platform flight is serialised behind one
    // shared queue, so a hung native call on a cheap OEM build would
    // otherwise leave `captureBlockedState` null forever — skeletons
    // spinning over a payload that already fetched, with no retry short
    // of leaving the screen. On timeout the gate settles as
    // protection-unavailable (the existing warning + announce path) and
    // the late hold is released the moment it lands (release is
    // idempotent in screenCapture.ts), so nothing leaks or double-clears.
    const timer = setTimeout(() => {
      if (cancelled || release || timedOut) return;
      timedOut = true;
      setCaptureBlockedState(false);
      announce(CAPTURE_UNAVAILABLE);
    }, CAPTURE_SETTLE_TIMEOUT_MS);
    void acquireScreenCaptureProtection()
      .then((rel) => {
        clearTimeout(timer);
        if (cancelled || timedOut) rel();
        else {
          // A resolve is not proof of full coverage: web resolves a noop
          // and an iOS app-switcher failure leaves the recents thumbnail
          // uncovered (see lib/screenCapture). Settling as `false` (not
          // `true`) on a gap still ends the gate — `captureBlockedState`
          // is non-null either way, so the payload shows under the
          // existing header warning instead of claiming blocked.
          const gap = hasCaptureProtectionGap();
          release = rel;
          setCaptureBlockedState(!gap);
          if (gap) announce(CAPTURE_UNAVAILABLE);
        }
      })
      .catch(() => {
        clearTimeout(timer);
        if (cancelled || timedOut) return;
        setCaptureBlockedState(false);
        announce(CAPTURE_UNAVAILABLE);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      release?.();
    };
  }, [sensitiveVisible]);
  const captureSettled = !sensitiveVisible || captureBlockedState !== null;

  // Staged heavy reveal (#6): the single heavyReady+capture flip used to
  // mount the error history overflow, up to 40 messages (bounded-JSON walks
  // included) and the waterfall overflow in one synchronous commit. Advance
  // one stage per animation frame instead — 1: error retry history,
  // 2: stored content, 3: waterfall overflow — so each commit carries a
  // bounded slice of work. Stages only advance while both gates are open,
  // and a closed gate (new sensitive payload re-arming capture) resets to 0.
  const revealReady = heavyReady && captureSettled;
  // Below-fold cheap sections (#2): gated on `heavyReady` alone — the
  // InteractionManager/transitionEnd race — never on capture settling or
  // the staged reveal (cost/tokens/performance/routing carry no
  // capture-protected payload). The race is itself the deep-link fast
  // path: with no transition running, `runAfterInteractions` fires on
  // the next drain rather than waiting out the 1000ms fallback bound,
  // so a screen that mounts already settled never blanks these sections
  // for a second; during a push it fires at transition end, keeping
  // ~350 native views out of the animation's frames.
  const belowFoldReady = heavyReady;
  const [revealStage, setRevealStage] = useState(0);
  const [prevRevealReady, setPrevRevealReady] = useState(revealReady);
  if (prevRevealReady !== revealReady) {
    setPrevRevealReady(revealReady);
    if (!revealReady) setRevealStage(0);
  }
  useEffect(() => {
    if (!revealReady || revealStage >= 3) return;
    const raf = requestAnimationFrame(() => {
      setRevealStage((stage) => Math.min(3, stage + 1));
    });
    return () => cancelAnimationFrame(raf);
  }, [revealReady, revealStage]);

  const verdict = useMemo(
    () =>
      internVerdict(
        headerVerdict(
          contentData,
          contentIsPending,
          contentIsError,
          contentError,
          !online && (contentIsPending || contentFetchStatus === 'paused')
        )
      ),
    [contentData, contentIsPending, contentIsError, contentError, contentFetchStatus, online]
  );

  // Announce the deferred reveal on its visibility edge (#15, completed):
  // content landing above the reader (and the waterfall growing 8 → 40
  // rows) must not be silent whenever it lands. The edge is *visibility*,
  // not the bare heavyReady flip — heavyReady can fire a full second
  // before a slow content fetch (or the capture gate) settles, and an
  // error-only payload has no stored input/output at all, yet carries the
  // decisive "Failed after N attempts" verdict. A fresh generation id
  // re-arms the edge so a new record announces again.
  const chainLength = g.provider_responses?.length ?? 0;
  const hasStoredPayload = Boolean(
    contentData &&
    ((contentData.input !== null && contentData.input !== undefined) ||
      contentData.output?.completion ||
      contentData.output?.reasoning)
  );
  const nothingStored = isNothingStored(contentData, contentIsPending, contentIsError);
  const contentUnavailable =
    contentError !== null && isContentUnavailable(contentError) && contentData === undefined;
  const contentVisible =
    revealStage >= 3 &&
    (hasStoredPayload || !!contentData?.error || nothingStored || contentUnavailable);
  const prevVisibleRef = useRef<{ id: string; visible: boolean }>({ id: g.id, visible: false });
  const hasErrorPayload = !!contentData?.error;
  useEffect(() => {
    const prev = prevVisibleRef.current;
    const wasVisible = prev.id === g.id ? prev.visible : false;
    prevVisibleRef.current = { id: g.id, visible: contentVisible };
    if (wasVisible || !contentVisible) return;
    const parts: string[] = [];
    if (verdict) parts.push(verdict.text);
    else if (hasStoredPayload || hasErrorPayload) parts.push('Stored content loaded');
    else return;
    if (chainLength > FIRST_ATTEMPT_ROWS) {
      parts.push(`showing ${Math.min(chainLength, 40)} of ${chainLength} attempts`);
    }
    announce(parts.join(' — '));
  }, [contentVisible, verdict, hasStoredPayload, hasErrorPayload, chainLength, g.id]);

  // Long-press disclosure (#19), hoisted: selectable sensitive text also
  // lives in the error section and the routing ids, not only in the stored
  // payload — named here once, above all of them.
  // Keys off the same field list `RoutingSection` renders copyable
  // (`ROUTING_ID_FIELDS`), so every selectable routing value — workspace,
  // session, external user, response cache included — counts here (#5).
  const hasRoutingIds = ROUTING_ID_FIELDS.some((f) => displayText(g[f.key], '') !== '');
  const showCopyDisclosure = sensitiveVisible || hasRoutingIds;

  // Record-refresh failure over retained data (#13): the header footnote
  // alone was the only signal — no inline notice, no retry. Mirror Activity:
  // PartialNotice+Retry owns the failure, and the header FreshnessNote drops
  // its error prop below so one failure is not announced twice. The notice
  // therefore carries the Retry-After wait (`disabledUntil`) and speaks its
  // mount label (`announceOnMount` — this conditional mount IS the failure
  // arriving, and no FreshnessNote flip announces behind it any more).
  const showRecordNotice = recordIsError;
  const showRecordPaused = !recordIsError && recordFetchStatus === 'paused';

  return (
    <Section gap={theme.spacing.xl}>
      {showRecordNotice ? (
        <PartialNotice
          failedCount={1}
          noun="refresh"
          onRetry={onRefetchRecord}
          busy={recordIsFetching}
          paused={recordFetchStatus === 'paused'}
          disabledUntil={freshnessError?.retryAfterUntil}
          announceOnMount
        />
      ) : showRecordPaused ? (
        <Text variant="caption" tone="secondary">
          Offline — showing the last loaded request.
        </Text>
      ) : null}

      {/* 1 — header: identity, verdict, cost, and both copy actions. The
          export actions used to sit after eight sections at the very
          bottom; they are the screen's exit actions, so they live here. */}
      <GenerationHeader
        g={g}
        verdict={verdict}
        freshnessTimestamp={freshnessTimestamp}
        freshnessError={showRecordNotice ? null : freshnessError}
        captureFailed={sensitiveVisible && captureBlockedState === false}
      />

      {showCopyDisclosure ? (
        <Note
          title="Copying text from this screen"
          body="Copies you make by long-pressing selectable text on this screen — stored content, any error or raw response, and routing ids below — are not registered: they will not auto-clear, survive wipe and disconnect, and on Android a clipboard preview may flash."
        />
      ) : null}

      {/* 2 — the failure itself, when the generation failed. It used to
          render last, after the stored-content section it explains. Its
          retry history defers like the waterfall (#12); head/message/raw
          stay up front, gated only on capture settling (#18). */}
      {contentData?.error && !captureSettled ? <ErrorSettleSkeleton /> : null}
      {contentData?.error && captureSettled ? (
        <GenerationErrorSection
          content={contentData}
          totalCost={g.total_cost}
          heavyReady={revealStage >= 1}
        />
      ) : null}

      {/* 3 — stored content (or why there is none) */}
      <ContentSection
        data={contentData}
        isPending={contentIsPending}
        isError={contentIsError}
        error={contentError}
        fetchStatus={contentFetchStatus}
        isFetching={contentIsFetching}
        onRefetch={onRefetchContent}
        heavyReady={revealStage >= 2}
      />

      {/* 4 — provider waterfall */}
      <WaterfallSection g={g} heavyReady={revealStage >= 3} />

      {/* 5–8 — cost, tokens, performance, routing/tools. Below the fold
          and cheap per-section, but ~350 native views in aggregate:
          during a push transition they mount behind their settled
          SectionHeaders over skeleton bars (`belowFoldReady`, #2)
          instead of competing with the animation frames. The
          InteractionManager race is the deep-link fast path (fires on
          the next drain with no transition running), so an already-
          settled mount shows them within a frame or two. */}
      {belowFoldReady ? <CostSection g={g} /> : <BelowFoldPlaceholder title="Cost" />}
      {belowFoldReady ? <TokenSection g={g} /> : <BelowFoldPlaceholder title="Tokens" />}
      {belowFoldReady ? <PerformanceSection g={g} /> : <BelowFoldPlaceholder title="Performance" />}
      {belowFoldReady ? <RoutingSection g={g} /> : <BelowFoldPlaceholder title="Routing" />}
    </Section>
  );
}

/* ------------------------------------------------------------------- cost -- */

const CostSection = memo(function CostSection({ g }: { g: Generation }) {
  const theme = useTheme();

  // A side that `/generation` did not report is unavailable, not zero: two
  // absent values "agree" trivially, which would assert a coincidence.
  const cost = g.total_cost;
  const accountUsage = g.usage;
  const agreeState: 'agree' | 'differ' | 'unknown' =
    cost === null || cost === undefined || accountUsage === null || accountUsage === undefined
      ? 'unknown'
      : Math.abs(cost - accountUsage) < 1e-12
        ? 'agree'
        : 'differ';
  const upstream = g.upstream_inference_cost;
  // `upstream_inference_cost` is only sent for BYOK requests; a 0/null on a
  // non-BYOK record is the absent sentinel, not a measured $0 provider
  // charge (#6) — treating it as reported invented a whole-charge margin.
  const hasUpstream =
    upstream !== null && upstream !== undefined && (upstream !== 0 || g.is_byok === true);
  const spread =
    hasUpstream && cost !== null && cost !== undefined ? saturate(cost - upstream) : null;

  return (
    <View>
      <SectionHeader title="Cost" />
      <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
        <Field
          label="Charged to you"
          value={money(g.total_cost)}
          unavailable={cost === null || cost === undefined}
          note="total_cost — the figure on your OpenRouter invoice"
        />
        <Field
          label="Accounted usage"
          value={money(g.usage)}
          unavailable={accountUsage === null || accountUsage === undefined}
          note={
            agreeState === 'agree'
              ? 'usage — documented as equal to total_cost, and it is here'
              : agreeState === 'differ'
                ? 'usage — differs from total_cost on this request'
                : 'usage — compared with total_cost only when both were reported'
          }
          tone={agreeState === 'differ' ? 'warning' : 'primary'}
        />

        <Divider />

        {/* The short reading stays visible; the full explanation sits
            behind the disclosure rather than spending the fold on prose.
            Uncapped like the Field notes: at 2x Dynamic Type a two-line
            cap ellipsized these sentences mid-thought for large-type
            readers. Field names are plain text here — a caption is not
            markdown, and literal backticks read as a rendering bug. */}
        <Text
          variant="caption"
          tone={agreeState === 'differ' ? 'warning' : 'tertiary'}
          style={styles.explain}
        >
          {agreeState === 'agree'
            ? 'Usage and total_cost match on this request.'
            : agreeState === 'differ'
              ? 'Usage differs from total_cost here — the charged cost is the first figure above.'
              : 'One figure was not reported, so the two cannot be compared.'}
        </Text>
        <Disclosure title="What OpenRouter documents">
          <Text variant="caption" tone="secondary" style={styles.explain}>
            {agreeState === 'agree'
              ? 'OpenRouter documents usage and total_cost as equal.'
              : agreeState === 'differ'
                ? 'OpenRouter documents usage and total_cost as equal; usage is shown as reported, not corrected.'
                : 'OpenRouter documents usage and total_cost as equal when both are reported.'}
          </Text>
        </Disclosure>

        <Field
          label="Upstream provider cost"
          value={hasUpstream ? money(upstream) : NOT_REPORTED}
          unavailable={!hasUpstream}
          note={
            !hasUpstream
              ? g.is_byok
                ? 'Not reported for this request.'
                : 'Not reported — only sent for BYOK requests.'
              : g.is_byok
                ? 'upstream_inference_cost — what the provider billed directly to your own provider key. Not billed by OpenRouter.'
                : 'upstream_inference_cost — what the provider billed OpenRouter. Not charged to you.'
          }
        />

        {spread !== null ? (
          <Field
            label="Difference"
            value={formatMoney(Math.abs(spread))}
            note={
              g.is_byok
                ? spread > 0
                  ? 'You were charged this much more on OpenRouter than the provider billed your own key — the provider charge was not billed by OpenRouter.'
                  : spread < 0
                    ? 'OpenRouter charged this much less than the provider billed your own key.'
                    : 'Charged cost and the provider-billed cost are the same.'
                : spread > 0
                  ? 'You paid this much more than the provider charged OpenRouter — OpenRouter margin, after any cache discount.'
                  : spread < 0
                    ? 'You paid this much less than the provider charged OpenRouter.'
                    : 'Charged cost and upstream cost are the same.'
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
          <Field label="Cache discount" value={formatMoney(0)} note="No cache discount applied." />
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
});

/* ----------------------------------------------------------------- tokens -- */

/**
 * One token-count tile. A missing count shows a short dash sighted (so the
 * tile column stays aligned) while the accessible label carries the full
 * "Not reported" wording; the grouped wrapper owns that label so Stat's
 * children are not read against a contradictory visible value.
 */
function TokenTile({
  label,
  value,
  style,
}: {
  label: string;
  /** Raw count: the spoken unit pluralises on it, and a missing count drops "tokens" (#10). */
  value: number | null | undefined;
  style?: React.ComponentProps<typeof View>['style'];
}) {
  const unavailable = value === null || value === undefined || !Number.isFinite(value);
  const fullValue = unavailable ? NOT_REPORTED : formatTokens(value, false);
  const unit = unavailable ? '' : value === 1 ? ' token' : ' tokens';
  return (
    <View accessible accessibilityLabel={`${label}: ${fullValue}${unit}`} style={style}>
      <Stat
        label={label}
        value={unavailable ? '—' : fullValue}
        detail={unavailable || value !== 1 ? 'tokens' : 'token'}
      />
    </View>
  );
}

const TokenSection = memo(function TokenSection({ g }: { g: Generation }) {
  const theme = useTheme();
  const fontScaleRaw = PixelRatio.getFontScale();
  const fontScale = Number.isFinite(fontScaleRaw) ? Math.min(2, Math.max(1, fontScaleRaw)) : 1;
  const tileStyle = [styles.tokenStat, { flexBasis: 96 * fontScale }];

  const hasOpenRouterPrompt = g.tokens_prompt !== null && g.tokens_prompt !== undefined;
  const hasOpenRouterCompletion = g.tokens_completion !== null && g.tokens_completion !== undefined;
  const openRouterTotal =
    hasOpenRouterPrompt && hasOpenRouterCompletion
      ? saturate((g.tokens_prompt ?? 0) + (g.tokens_completion ?? 0))
      : null;

  const hasNativePrompt = g.native_tokens_prompt !== null && g.native_tokens_prompt !== undefined;
  const hasNativeCompletion =
    g.native_tokens_completion !== null && g.native_tokens_completion !== undefined;
  const nativeTotal =
    hasNativePrompt && hasNativeCompletion
      ? saturate((g.native_tokens_prompt ?? 0) + (g.native_tokens_completion ?? 0))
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
          <TokenTile label="Prompt" value={g.tokens_prompt} style={tileStyle} />
          <TokenTile label="Completion" value={g.tokens_completion} style={tileStyle} />
        </View>
        <View style={{ marginTop: theme.spacing.md }}>
          <Field
            label="Total tokens"
            value={openRouterTotal === null ? NOT_REPORTED : formatTokens(openRouterTotal, false)}
            unavailable={openRouterTotal === null}
            note={
              openRouterTotal === null
                ? 'A total is only shown when both counts were reported — it is not derived from a partial pair.'
                : undefined
            }
          />
        </View>

        <View style={{ height: theme.spacing.md }} />
        <Divider />
        <View style={{ height: theme.spacing.md }} />

        <Text variant="overline" tone="tertiary">
          Native provider count
        </Text>

        {hasNativePrompt || hasNativeCompletion ? (
          <View>
            <View style={styles.tokenStats}>
              <TokenTile label="Prompt" value={g.native_tokens_prompt} style={tileStyle} />
              <TokenTile label="Completion" value={g.native_tokens_completion} style={tileStyle} />
            </View>
            <View style={{ marginTop: theme.spacing.md }}>
              <Field
                label="Total native tokens"
                value={nativeTotal === null ? NOT_REPORTED : formatTokens(nativeTotal, false)}
                unavailable={nativeTotal === null}
                note={
                  nativeTotal === null
                    ? 'A total is only shown when both counts were reported — it is not derived from a partial pair.'
                    : undefined
                }
              />
            </View>
          </View>
        ) : (
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.xs }}>
            {NOT_REPORTED} — no native prompt or completion counts reported for this request.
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

        <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.lg }}>
          OpenRouter counts tokens for billing; the provider counts natively — the two can differ.
        </Text>
        <Disclosure title="Why the two counts can disagree">
          <Text variant="caption" tone="secondary">
            A provider may merge, truncate, or add tokens of its own; you are charged on the
            accounted figure above.
          </Text>
        </Disclosure>
      </Surface>
    </View>
  );
});

/* ------------------------------------------------------------ performance -- */

const PerformanceSection = memo(function PerformanceSection({ g }: { g: Generation }) {
  const theme = useTheme();

  const speed =
    g.generation_time !== null &&
    g.generation_time !== undefined &&
    g.generation_time > 0 &&
    g.tokens_completion !== null &&
    g.tokens_completion !== undefined &&
    g.tokens_completion > 0
      ? saturate(g.tokens_completion / (g.generation_time / 1000))
      : null;

  return (
    <View>
      <SectionHeader title="Performance" />
      <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
        <Field
          label="Latency"
          value={num(g.latency, (n) => formatDuration(n))}
          unavailable={g.latency === null || g.latency === undefined}
          note="Total request time as OpenRouter measured it."
        />
        <Field
          label="Time to first byte"
          value={num(g.first_byte_time, (n) => formatDuration(n))}
          unavailable={g.first_byte_time === null || g.first_byte_time === undefined}
          note="Queue plus provider time before the first byte was sent."
        />
        <Field
          label="Generation time"
          value={num(g.generation_time, (n) => formatDuration(n))}
          unavailable={g.generation_time === null || g.generation_time === undefined}
          note={
            g.streamed
              ? 'Streaming window — first byte to last token.'
              : 'First byte to last token.'
          }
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
          />
        )}

        <Divider />

        {/* Finish reasons promote to the stacked treatment by rendered
            length (#7), like the routing enums below: a long provider
            finish string must not squeeze into the right column. */}
        {needsStackedValue(text(g.finish_reason)) ? (
          <StackedField
            label="Finish reason"
            value={text(g.finish_reason)}
            unavailable={g.finish_reason === null || g.finish_reason === undefined}
            note="OpenRouter’s normalised value."
          />
        ) : (
          <Field
            label="Finish reason"
            value={text(g.finish_reason)}
            unavailable={g.finish_reason === null || g.finish_reason === undefined}
            note="OpenRouter’s normalised value."
          />
        )}
        {needsStackedValue(text(g.native_finish_reason)) ? (
          <StackedField
            label="Native finish reason"
            value={text(g.native_finish_reason)}
            unavailable={g.native_finish_reason === null || g.native_finish_reason === undefined}
            note="The provider’s own value, verbatim. Its wording may differ from the normalised value above."
          />
        ) : (
          <Field
            label="Native finish reason"
            value={text(g.native_finish_reason)}
            unavailable={g.native_finish_reason === null || g.native_finish_reason === undefined}
            note="The provider’s own value, verbatim. Its wording may differ from the normalised value above."
          />
        )}
      </Surface>
    </View>
  );
});

/* --------------------------------------------------------------- routing -- */

const RoutingSection = memo(function RoutingSection({ g }: { g: Generation }) {
  const theme = useTheme();

  // Short enums stay in the label-left/value-right Field rows.
  const simple: { label: string; value: string | null | undefined; note?: string }[] = [
    { label: 'Data region', value: g.data_region, note: 'Where this request was processed.' },
    { label: 'Service tier', value: g.service_tier },
    { label: 'Router', value: g.router },
    { label: 'API type', value: g.api_type },
    { label: 'Origin', value: g.origin },
    { label: 'App', value: g.app_id === null || g.app_id === undefined ? null : String(g.app_id) },
    { label: 'Preset', value: g.preset_id },
  ];
  const present = simple.filter((entry) => text(entry.value, '') !== '');
  // Promotion by rendered length, not field identity (#7): a long enum
  // value (a 60-char origin or router name) joins the stacked group
  // below instead of squeezing into the right-aligned Field column.
  const inlineSimple = present.filter((entry) => !needsStackedValue(text(entry.value, '')));
  const promotedSimple = present.filter((entry) => needsStackedValue(text(entry.value, '')));

  // Identifier-shaped values get the mono stacked treatment: a 36-char
  // workspace/session id or an email cannot fit beside its label in the
  // right-aligned Field column, and these are values a reader copies.
  // Built from the shared `ROUTING_ID_FIELDS` list (#5) — the same list
  // the copy-disclosure predicate reads.
  const long: { label: string; value: string | null | undefined; note?: string }[] = [
    ...promotedSimple,
    ...ROUTING_ID_FIELDS.map((f) => ({ label: f.label, value: g[f.key], note: f.note })),
  ];
  const presentLong = long.filter((entry) => displayText(entry.value, '') !== '');

  return (
    <View>
      <SectionHeader title="Routing" />
      <Surface level="base" padding={theme.spacing.lg}>
        {present.length === 0 && presentLong.length === 0 ? (
          <Text variant="callout" tone="tertiary">
            OpenRouter reported no routing metadata for this request.
          </Text>
        ) : null}

        {inlineSimple.length > 0
          ? inlineSimple.map((entry, i) => (
              <View key={entry.label} style={i === 0 ? undefined : { marginTop: theme.spacing.md }}>
                <Field label={entry.label} value={text(entry.value)} note={entry.note} />
              </View>
            ))
          : null}

        {presentLong.length > 0 ? (
          <View
            style={{
              marginTop: inlineSimple.length > 0 ? theme.spacing.md : undefined,
              gap: theme.spacing.md,
            }}
          >
            {inlineSimple.length > 0 ? <Divider /> : null}
            {presentLong.map((entry) => {
              // Verbatim path (#9): strip controls/BiDi only, then bound at
              // 900 with an honest clipped note — never the 256 single-line
              // cap, which truncated silently and let selectable copy pass
              // the slice off as the complete value.
              const cleaned = displayText(entry.value, '');
              const clippedValue = truncate(cleaned, 900);
              const note = [
                entry.note,
                clippedValue.clipped
                  ? `Showing the first 900 of ${formatInteger(cleaned.length)} characters.`
                  : null,
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <StackedField
                  key={entry.label}
                  label={entry.label}
                  value={clippedValue.text}
                  note={note !== '' ? note : undefined}
                />
              );
            })}
          </View>
        ) : null}
      </Surface>

      <MediaSection g={g} />
    </View>
  );
});

/** The non-text modality counters. Shown only when something was sent. */
const MediaSection = memo(function MediaSection({ g }: { g: Generation }) {
  const theme = useTheme();
  // Singulars are spelled out: stripping a trailing "s" would turn
  // "fetches" into "fetche", so the naive plural-strip is wrong for one of
  // the five units actually used here.
  const rows: {
    label: string;
    value: number | null | undefined;
    unit: string;
    singular: string;
  }[] = [
    { label: 'Media in prompt', value: g.num_media_prompt, unit: 'items', singular: 'item' },
    {
      label: 'Audio in prompt',
      value: g.num_input_audio_prompt,
      unit: 'items',
      singular: 'item',
    },
    {
      label: 'Media in completion',
      value: g.num_media_completion,
      unit: 'items',
      singular: 'item',
    },
    { label: 'Search results', value: g.num_search_results, unit: 'results', singular: 'result' },
    { label: 'Fetches', value: g.num_fetches, unit: 'fetches', singular: 'fetch' },
  ];
  const present = rows.filter((r) => r.value !== null && r.value !== undefined);
  const engine = text(g.web_search_engine, '');

  if (present.length === 0 && engine === '') return null;

  return (
    <View style={{ marginTop: theme.spacing.xl }}>
      <SectionHeader title="Tools & media" />
      <Surface level="base" padding={theme.spacing.lg}>
        {engine === '' ? null : <Field label="Web search engine" value={engine} />}
        {present.map((row, i) => (
          <View
            key={row.label}
            style={i === 0 && engine === '' ? undefined : { marginTop: theme.spacing.md }}
          >
            {/* Unit composed into the value (#8), the TokenTile pattern:
                a bare unit in the note slot floated alone under the
                label at the opposite edge from its count, and spoke as
                "Media in prompt: 5. items". */}
            <Field
              label={row.label}
              value={
                row.value === null || row.value === undefined || !Number.isFinite(row.value)
                  ? NOT_REPORTED
                  : `${formatInteger(row.value)} ${row.value === 1 ? row.singular : row.unit}`
              }
            />
          </View>
        ))}
      </Surface>
    </View>
  );
});

/* ------------------------------------------------------------- waterfall -- */

/** Attempts mounted during the navigation transition; the rest follow. */
const FIRST_ATTEMPT_ROWS = 8;

const WaterfallSection = memo(function WaterfallSection({
  g,
  heavyReady = true,
}: {
  g: Generation;
  heavyReady?: boolean;
}) {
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
    const beforeProviders = new Set<string>();
    let unnamedBefore = 0;
    for (const entry of before) {
      const name = text(entry?.provider_name, '');
      if (name !== '') beforeProviders.add(name);
      else unnamedBefore += 1;
    }
    const reportedFailedBefore = before.filter(
      (e) => e && e.status !== null && e.status !== undefined && !isSuccess(e.status)
    ).length;
    const unreportedBefore = before.length - reportedFailedBefore;

    const allProviders = new Set<string>();
    for (const entry of chain) {
      const name = text(entry?.provider_name, '');
      if (name !== '') allProviders.add(name);
    }

    return {
      successIndex,
      attemptsBefore: before.length,
      failedProviderCount: beforeProviders.size,
      providerCount: allProviders.size,
      unnamedBefore,
      reportedFailedBefore,
      unreportedBefore,
    };
  }, [chain]);

  if (!chain || chain.length === 0) {
    return (
      <View>
        <SectionHeader title="Provider waterfall" />
        <Note
          title="No attempt chain reported"
          body="OpenRouter did not send an upstream attempt chain for this request. It is populated once a provider was actually contacted, and stays empty for a request rejected before routing."
        />
      </View>
    );
  }

  const total = chain.length;
  const succeeded = summary ? summary.successIndex : -1;
  const attemptsBefore = summary ? summary.attemptsBefore : 0;
  const failedProviders = summary ? summary.failedProviderCount : 0;
  const providerCount = summary ? summary.providerCount : 0;
  const winner = succeeded >= 0 ? chain[succeeded] : undefined;

  const reportedFailed = summary?.reportedFailedBefore ?? attemptsBefore;
  const unreported = summary?.unreportedBefore ?? 0;
  const afterWinner =
    succeeded >= 0 && total > succeeded + 1
      ? ' Attempts after the serving attempt are listed below.'
      : '';
  const headline =
    succeeded < 0
      ? reportedFailed === 0
        ? `No attempt in the chain returned a success status. ${total} ${total === 1 ? 'attempt was' : 'attempts were'} reported without a status — none is shown as failed.`
        : reportedFailed === total
          ? `No attempt succeeded. All ${total} ${total === 1 ? 'attempt' : 'attempts'} reported failure.`
          : `No attempt succeeded. ${reportedFailed} of ${total} ${total === 1 ? 'attempt' : 'attempts'} reported failure; ${unreported} had no reported status.`
      : attemptsBefore === 0
        ? total === 1
          ? 'Served on the first attempt — no fallback was needed.'
          : `Served on the first of ${total} attempts.${afterWinner}`
        : (summary?.unnamedBefore ?? 0) > 0
          ? `${attemptsBefore} ${attemptsBefore === 1 ? 'attempt' : 'attempts'} did not serve the request before ${text(winner?.provider_name, 'this one')} answered.${afterWinner}`
          : `${attemptsBefore} ${attemptsBefore === 1 ? 'attempt' : 'attempts'} across ${failedProviders} ${
              failedProviders === 1 ? 'provider' : 'providers'
            } did not serve the request before ${text(winner?.provider_name, 'this one')} answered${
              providerCount > failedProviders + 1 ? `, ${providerCount} providers in total.` : '.'
            }${afterWinner}`;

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
      <View style={{ gap: theme.spacing.md }}>
        {(heavyReady ? chain.slice(0, 40) : chain.slice(0, FIRST_ATTEMPT_ROWS)).map((entry, i) =>
          entry ? (
            <AttemptRow
              key={`${i}-${entry.id ?? entry.endpoint_id ?? 'attempt'}`}
              attempt={entry}
              index={i}
              total={total}
            />
          ) : null
        )}
        {!heavyReady && chain.length > FIRST_ATTEMPT_ROWS ? (
          <Text variant="caption" tone="tertiary">
            {`Showing the first ${formatInteger(FIRST_ATTEMPT_ROWS)} of ${formatInteger(chain.length)} attempts — the rest load when the screen settles.`}
          </Text>
        ) : chain.length > 40 ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="caption" tone="tertiary">
              Showing first 40 of {chain.length} attempts — the rest are on the logs page.
            </Text>
            <InlineLink
              role="link"
              label="Open the OpenRouter logs page for the remaining attempts"
              accessibilityHint="Opens openrouter.ai in your browser"
              onPress={openLogsPage}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
});

/* --------------------------------------------------------------- content -- */

/**
 * The stored-content payload, mounted only once the heavy-deferral gate
 * opens — so its `resolveInput` walk (and every message card's bounded-JSON
 * render) runs after the navigation transition, not during it. The cheap
 * states around it (pending skeleton, offline wait, not-logged note) stay in
 * `ContentSection` and render immediately.
 */
const StoredContentPayload = memo(function StoredContentPayload({
  data,
}: {
  data: GenerationContent;
}) {
  const theme = useTheme();
  const resolved = useMemo(() => resolveInput(data.input), [data.input]);

  return (
    <View style={{ gap: theme.spacing.lg }}>
      {resolved?.kind === 'prompt' ? <ContentBlock label="Prompt" body={resolved.body} /> : null}

      {resolved?.kind === 'messages' ? <MessageList items={resolved.items} /> : null}

      {resolved?.kind === 'other' ? (
        <ContentBlock
          label="Input (unrecognised shape)"
          body={resolved.body}
          total={resolved.total}
          totalIsLowerBound={resolved.totalIsLowerBound}
        />
      ) : null}

      {data.output?.completion ? (
        <ContentBlock label="Completion" body={data.output.completion} />
      ) : null}

      {data.output?.reasoning ? (
        <ContentBlock label="Reasoning" body={data.output.reasoning} limit={1200} />
      ) : null}

      {!resolved && !data.output?.completion && !data.output?.reasoning ? (
        <Note title="Stored content" body={NOT_RECORDED} />
      ) : null}
    </View>
  );
});

const ContentSection = memo(function ContentSection({
  data,
  isPending,
  isError,
  error,
  fetchStatus,
  isFetching,
  onRefetch,
  heavyReady = true,
}: {
  data: GenerationContent | undefined;
  isPending: boolean;
  isError: boolean;
  error: ApiError | null;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  isFetching: boolean;
  onRefetch: () => void;
  heavyReady?: boolean;
}) {
  const theme = useTheme();
  const { fontScale } = useWindowDimensions();
  // FontScale-scaled token line heights for the pending/deferred content
  // skeletons below (the RequestSkeleton rule): scaled line boxes, never
  // raw dp heights — overline labels over ~3 body lines of stored text.
  const scaledLineHeight = (lineHeight: number) =>
    lineHeight * (Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1);
  const online = useIsOnline();
  // Broadened beyond the pending-only helper: a post-error retry tapped
  // while offline is paused (not pending), and leaving the stale error as
  // the verdict made a waiting retry look idle.
  const offlinePending = !online && (isPending || fetchStatus === 'paused');
  useAnnouncePausedWaiting(fetchStatus, isPending || isError);

  const hasRetained = data !== undefined;
  const unavailable = error !== null && isContentUnavailable(error) && !hasRetained;
  const nothingStored = isNothingStored(data, isPending, isError);

  // Cheap shape predicate only — the resolving walk lives in the deferred
  // payload above, so nothing heavy runs before the gate opens. An all-null
  // output object is NOT a payload shape (#18): it falls through to the
  // nothing-stored explanation instead of an empty payload render.
  const hasPayloadShape =
    data !== undefined &&
    ((data.input !== null && data.input !== undefined) ||
      Boolean(data.output?.completion) ||
      Boolean(data.output?.reasoning));

  // One verdict per state (#1): with retained data the offline pause is a
  // single PartialNotice-style line over the payload, never an ErrorState
  // AND a waiting caption stacked over readable content.
  const showOfflineError = offlinePending && !hasRetained;
  const showOfflineRetained = offlinePending && hasRetained;
  const showRetainedError = error !== null && hasRetained && !showOfflineRetained;
  // The paused-wait caption stands only when neither offline verdict above
  // is already saying it. Drives both the pre-mounted live region's fill
  // and the visible caption below.
  const showPausedWaiting = fetchStatus === 'paused' && !showOfflineError && !showOfflineRetained;

  // Error-only payload (#11): a recorded failure with no input and no
  // completion/reasoning. The GenerationErrorSection above owns that story,
  // so this section must not leave a bare "Stored content" heading over
  // nothing — unless a retained-data notice still needs rendering here, in
  // which case the notices render without the heading.
  const errorOnly =
    Boolean(data?.error) &&
    !(data?.input !== null && data?.input !== undefined) &&
    !data?.output?.completion &&
    !data?.output?.reasoning;
  const showNoticesOnly = errorOnly && (showOfflineRetained || showRetainedError);

  // Generic content-error announcement (#14): `ErrorState` seeds its
  // announcement at mount, so a content read settling into its error branch
  // (which the header verdict deliberately excludes for generic failures)
  // was never announced natively. Announce on the off->on/message edge here,
  // native only — on web the alert block announces on insertion.
  const prevContentErrorRef = useRef<string | null>(null);
  const genericContentMessage =
    error !== null && !unavailable && !hasRetained && !offlinePending ? error.message : null;
  useEffect(() => {
    const prev = prevContentErrorRef.current;
    prevContentErrorRef.current = genericContentMessage;
    if (Platform.OS === 'web') return;
    if (genericContentMessage !== null && prev !== genericContentMessage) {
      announce(genericContentMessage);
    }
  }, [genericContentMessage]);

  if (errorOnly && !showNoticesOnly) return null;

  return (
    <View>
      {errorOnly ? null : <SectionHeader title="Stored content" />}

      {showOfflineError ? (
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={onRefetch}
          busy={isFetching}
          paused={fetchStatus === 'paused'}
          compact
        />
      ) : null}

      {showOfflineRetained ? (
        <PartialNotice
          failedCount={1}
          noun="content refresh"
          onRetry={onRefetch}
          busy={isFetching}
          paused={fetchStatus === 'paused'}
          disabledUntil={error?.retryAfterUntil}
        />
      ) : null}
      {showOfflineRetained ? (
        <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
          Showing last loaded content — refresh paused offline.
        </Text>
      ) : null}

      {/* Pre-mounted empty polite live region, web only (the TextField
          pattern): filled on the transition into the paused wait instead
          of mounting with its text. Native speaks through
          `useAnnouncePausedWaiting`; rendering this region natively too
          would double-speak the one sentence (#3). The visible caption
          carries no live region of its own. */}
      {Platform.OS === 'web' ? (
        <Text
          accessibilityLiveRegion="polite"
          testID="generation-content-waiting-live-region"
          style={styles.srOnly}
        >
          {showPausedWaiting ? WAITING_FOR_CONNECTION : ''}
        </Text>
      ) : null}
      {showPausedWaiting ? (
        <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.sm }}>
          {WAITING_FOR_CONNECTION}
        </Text>
      ) : null}

      {isPending && !offlinePending ? (
        <Surface level="base" padding={theme.spacing.lg}>
          <SkeletonPulse>
            <Skeleton width="40%" height={scaledLineHeight(theme.type.overline.lineHeight)} />
            <Skeleton
              width="100%"
              height={scaledLineHeight(theme.type.body.lineHeight) * 3}
              style={{ marginTop: theme.spacing.md }}
            />
            <Skeleton
              width="40%"
              height={scaledLineHeight(theme.type.overline.lineHeight)}
              style={{ marginTop: theme.spacing.lg }}
            />
            <Skeleton
              width="100%"
              height={scaledLineHeight(theme.type.body.lineHeight) * 3}
              style={{ marginTop: theme.spacing.md }}
            />
          </SkeletonPulse>
        </Surface>
      ) : null}

      {unavailable ? (
        <Note
          title="Not logged for this request"
          body="OpenRouter only stores a request’s prompt and completion when Input & Output Logging is enabled on the account at the moment the generation runs. There is no backfill — turning logging on now cannot recover this one. Nothing is wrong with the request; the content simply was never kept."
        />
      ) : null}

      {error && !unavailable && !hasRetained && !offlinePending ? (
        <ErrorState
          error={error}
          onRetry={onRefetch}
          compact
          busy={isFetching}
          paused={fetchStatus === 'paused'}
        />
      ) : null}

      {showRetainedError ? (
        <PartialNotice
          failedCount={1}
          noun="content refresh"
          onRetry={onRefetch}
          busy={isFetching}
          paused={fetchStatus === 'paused'}
          disabledUntil={error?.retryAfterUntil}
          announceOnMount
        />
      ) : null}

      {nothingStored ? (
        <Note
          title="Not recorded"
          body="This generation carries no stored prompt, completion, or error — either logging was off when it ran, or the response was an error with nothing retained."
        />
      ) : null}

      {/* Gated on `!data?.error`: an error payload that also carries
          input/output would otherwise co-mount this deferred skeleton with
          the error section's capture-settle skeleton above — two sibling
          outermost SkeletonPulse animations running at once for up to the
          capture-settle deadline. The error skeleton owns the wait; the
          payload itself follows at heavyReady. */}
      {hasPayloadShape && !heavyReady && !data?.error ? (
        <Surface level="base" padding={theme.spacing.lg}>
          <SkeletonPulse>
            <Skeleton width="40%" height={scaledLineHeight(theme.type.overline.lineHeight)} />
            <Skeleton
              width="100%"
              height={scaledLineHeight(theme.type.body.lineHeight) * 3}
              style={{ marginTop: theme.spacing.md }}
            />
          </SkeletonPulse>
        </Surface>
      ) : null}

      {hasPayloadShape && heavyReady && data ? (
        <View
          style={
            showOfflineRetained || showRetainedError ? { marginTop: theme.spacing.md } : undefined
          }
        >
          <StoredContentPayload data={data} />
        </View>
      ) : null}
    </View>
  );
});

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

type PreviousError = NonNullable<
  NonNullable<GenerationContent['error']>['previous_errors']
>[number];

/** Rows mounted during the push transition; the rest follow at heavyReady (#12). */
const FIRST_ERROR_ROWS = 8;

const ErrorAttemptRow = memo(function ErrorAttemptRow({
  attempt,
  index,
}: {
  attempt: PreviousError;
  index: number;
}) {
  const theme = useTheme();
  const fontScaleRaw = PixelRatio.getFontScale();
  const fontScale = Number.isFinite(fontScaleRaw) ? Math.min(2, Math.max(1, fontScaleRaw)) : 1;
  const provider = text(attempt.provider_name, 'Unnamed provider');
  const truncated = useMemo(
    () => (attempt.message ? truncate(attempt.message, 900) : null),
    [attempt.message]
  );
  // Spoken-label string (#17/#6): the grouped row's explicit
  // accessibility label swallows descendants, so the clipped suffix the
  // sighted reader sees (as its own caption below) must be folded into
  // the label — but the selectable visible text stays provider-only.
  const visibleMessage = truncated
    ? `${truncated.text}${
        truncated.clipped
          ? ` … (clipped, ${formatInteger(attempt.message?.length ?? truncated.total)} ${
              (attempt.message?.length ?? truncated.total) === 1 ? 'character' : 'characters'
            } total)`
          : ''
      }`
    : null;
  return (
    <View
      style={[
        styles.attempt,
        {
          borderColor: theme.colors.border,
          borderWidth: theme.hairline,
          borderRadius: theme.radius.md,
          padding: theme.spacing.md,
          backgroundColor: theme.colors.surfaceSunken,
        },
      ]}
      accessible
      accessibilityLabel={[
        `Earlier attempt ${index + 1}`,
        provider,
        ...(attempt.code !== null && attempt.code !== undefined ? [`code ${attempt.code}`] : []),
        visibleMessage ?? 'no message',
      ].join(', ')}
    >
      <View style={styles.attemptHead}>
        <View style={[styles.attemptIndex, { flexShrink: 0, minWidth: Math.ceil(20 * fontScale) }]}>
          <Text variant="captionStrong" tone="tertiary" tabular numberOfLines={1}>
            {String(index + 1).padStart(2, '0')}
          </Text>
        </View>
        <Text variant="bodyStrong" style={styles.attemptProvider} numberOfLines={2}>
          {provider}
        </Text>
        {attempt.code !== null && attempt.code !== undefined ? (
          // Severity by the same `statusTone` mapping the waterfall uses
          // (#0): 429 warns, 5xx alarms, anything else neutral — never a
          // blanket amber over every code.
          <Chip label={sanitizeSingleLine(String(attempt.code))} tone={statusTone(attempt.code)} />
        ) : null}
      </View>
      {attempt.message && truncated ? (
        <>
          {/* Provider words only in the selectable text (#6): our
              clipped annotation is a separate caption below, so a
              long-press copy never passes our words off as the
              provider's. The spoken label above keeps the suffix. */}
          <Text variant="caption" tone="secondary" style={{ marginTop: 4 }} selectable>
            {truncated.text}
          </Text>
          {truncated.clipped ? (
            <Text variant="caption" tone="warning" style={{ marginTop: 4 }}>
              {`… (clipped, ${formatInteger(attempt.message?.length ?? truncated.total)} ${
                (attempt.message?.length ?? truncated.total) === 1 ? 'character' : 'characters'
              } total)`}
            </Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
});

const GenerationErrorSection = memo(function GenerationErrorSection({
  content,
  totalCost,
  heavyReady = true,
}: {
  content: GenerationContent;
  totalCost?: number | null;
  heavyReady?: boolean;
}) {
  const theme = useTheme();
  const error = content.error;
  if (!error) return null;

  // Verbatim path (#9): the schema keeps error messages uncapped, so render
  // them the same way — strip controls/BiDi only, then `truncate(900)` with
  // its clipped total actually reachable. Routing through the 256-char
  // single-line `text()` made the 900 cap and its honest total dead code
  // and silently ate the tail of long provider errors.
  const messageText = displayText(
    error.message,
    'OpenRouter recorded the failure without a message.'
  );
  const messageTruncated = truncate(messageText, 900);
  const history = error.previous_errors ?? [];
  const visibleRows = heavyReady ? history.slice(0, 40) : history.slice(0, FIRST_ERROR_ROWS);
  // A recorded failure with no status is still a failure; "HTTP null" is not a
  // status, it is the absence of one rendered as text.
  const statusText =
    error.status === null || error.status === undefined ? NOT_REPORTED : `HTTP ${error.status}`;
  const providerLabel = error.provider_name ? text(error.provider_name) : '';
  const summary = `${providerLabel ? `${providerLabel}, ` : ''}status ${
    error.status === null || error.status === undefined ? NOT_REPORTED : error.status
  }`;
  // Billing sentence gated on the header charge actually shown (#9): a
  // failed request the header prices at $0/unreported spent no provider
  // time the user is billed for.
  const billed =
    totalCost !== null && totalCost !== undefined && Number.isFinite(totalCost) && totalCost > 0
      ? totalCost
      : null;

  return (
    <View>
      <SectionHeader title="Generation error" />
      <Surface level="base" padding={theme.spacing.lg}>
        <View style={styles.errorHead}>
          {/* Reported-ness gates the alarm (#0): a null status is an
              absence, not a severe failure — neutral until a status was
              actually reported, then the shared `statusTone` severity. */}
          <Chip
            label={statusText}
            tone={
              error.status === null || error.status === undefined
                ? 'neutral'
                : statusTone(error.status)
            }
          />
          {providerLabel ? <Chip label={providerLabel} tone="warning" /> : null}
        </View>

        {/* Provider message only in the selectable text (#6): the
            clipped annotation is a separate caption below, so a copy
            never passes our words off as part of the provider error. */}
        <Text
          variant="bodyStrong"
          tone="primary"
          selectable
          style={{ marginTop: theme.spacing.md }}
        >
          {messageTruncated.text}
        </Text>
        {messageTruncated.clipped ? (
          <Text variant="caption" tone="warning" style={{ marginTop: theme.spacing.xs }}>
            {`… (clipped, ${formatInteger(messageText.length)} ${messageText.length === 1 ? 'character' : 'characters'} total)`}
          </Text>
        ) : null}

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
              {visibleRows.map((attempt, i) => (
                <ErrorAttemptRow key={`${i}-${attempt.code}`} attempt={attempt} index={i} />
              ))}
              {!heavyReady && history.length > FIRST_ERROR_ROWS ? (
                <Text variant="caption" tone="tertiary">
                  {`Showing the first ${formatInteger(FIRST_ERROR_ROWS)} of ${formatInteger(history.length)} earlier attempts — the rest load when the screen settles.`}
                </Text>
              ) : null}
              {heavyReady && history.length > 40 ? (
                <View style={{ gap: theme.spacing.xs }}>
                  <Text variant="caption" tone="tertiary">
                    Showing first 40 of {history.length} earlier attempts — the rest are on the logs
                    page.
                  </Text>
                  <InlineLink
                    role="link"
                    label="Open the OpenRouter logs page for the remaining earlier attempts"
                    accessibilityHint="Opens openrouter.ai in your browser"
                    onPress={openLogsPage}
                  />
                </View>
              ) : null}
            </View>
          </View>
        ) : (
          <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.md }}>
            {providerLabel
              ? 'No earlier attempts were recorded — this was the only provider contacted.'
              : 'No earlier attempts were recorded.'}
          </Text>
        )}

        <Text variant="caption" tone="tertiary" style={{ marginTop: theme.spacing.lg }}>
          {error.status !== null &&
          error.status !== undefined &&
          !isSuccess(error.status) &&
          billed !== null
            ? `${summary}. Billed ${formatMoney(billed)} — provider time may already have been spent.`
            : summary}
        </Text>
      </Surface>
    </View>
  );
});

/* ------------------------------------------------------------- clipboard -- */

/**
 * A plain-text digest of everything the app can see about this request. Built
 * for pasting into an issue: it is the same data the screen shows, with nulls
 * written as `null` rather than dropped, so a report never implies a field was
 * present when it was not.
 */
function buildDebugSummary(g: Generation): string {
  const line = (key: string, value: unknown): string =>
    `${key}: ${typeof value === 'string' ? sanitizeSingleLine(value) || 'null' : (value ?? 'null')}`;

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
    '— performance —',
    line('latency_ms', g.latency),
    line('first_byte_time_ms', g.first_byte_time),
    line('generation_time_ms', g.generation_time),
    line('moderation_latency_ms', g.moderation_latency),
    '',
    '— finish reasons —',
    line('finish_reason', g.finish_reason),
    line('native_finish_reason', g.native_finish_reason),
    '',
    '— routing —',
    line('data_region', g.data_region),
    line('service_tier', g.service_tier),
    line('router', g.router),
    line('origin', g.origin),
    line('workspace_id', g.workspace_id),
    line('request_id', g.request_id),
    line('api_type', g.api_type),
    line('preset_id', g.preset_id),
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
    chain.slice(0, 20).forEach((entry, i) => {
      lines.push(
        [
          `attempt ${i + 1}`,
          `status=${entry.status}`,
          `provider=${entry.provider_name ? sanitizeSingleLine(entry.provider_name) : 'null'}`,
          `latency_ms=${entry.latency ?? 'null'}`,
          `model=${entry.model_permaslug ? sanitizeSingleLine(entry.model_permaslug) : 'null'}`,
          `endpoint_id=${entry.endpoint_id ? sanitizeSingleLine(entry.endpoint_id) : 'null'}`,
          `id=${entry.id ? sanitizeSingleLine(entry.id) : 'null'}`,
          `is_byok=${entry.is_byok ?? 'null'}`,
          `routed_service_tier=${
            entry.routed_service_tier ? sanitizeSingleLine(entry.routed_service_tier) : 'null'
          }`,
        ].join('  ')
      );
    });
    if (chain.length > 20) lines.push(`… and ${chain.length - 20} more attempts (see logs page)`);
  }

  return lines.join('\n');
}

const styles = StyleSheet.create({
  field: {},
  fieldRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  fieldLabel: { flex: 1 },
  fieldValue: { textAlign: 'right' },
  stacked: {},
  explain: { marginTop: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  verdictRow: { flexDirection: 'row', alignItems: 'flex-start' },
  verdictText: { flexShrink: 1 },
  idRow: { flexDirection: 'row', alignItems: 'flex-start' },
  generationId: { flex: 1, flexShrink: 1 },
  skeletonChips: { flexDirection: 'row', gap: 8, marginTop: 12 },
  // Three token counts side by side do not fit a 320pt phone — `formatTokens`
  // can return eight digits. The row wraps and each cell takes a basis, so a
  // narrow screen reflows to two-and-one instead of running off the edge.
  tokenStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 12 },
  tokenStat: { flexGrow: 1, flexBasis: 96, minWidth: 0 },
  attempt: {},
  attemptHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  attemptIndex: { width: 20 },
  attemptProvider: { flex: 1 },
  attemptMeta: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8 },
  attemptMetaCell: { flexShrink: 0 },
  attemptModel: { flex: 1 },
  attemptTags: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  block: {},
  message: {},
  messageHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  messageHeadRole: { flex: 1, flexShrink: 1 },
  messageHeadCount: { flexShrink: 0 },
  errorHead: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  // Visually hidden but NOT display:none/visibility:hidden (which would
  // remove the live region from the accessibility tree): a 1px clipped,
  // transparent node carrying the paused-waiting announcement in place
  // (the TextField/activity srOnly pattern).
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    left: -9999,
    top: 0,
    opacity: 0,
    overflow: 'hidden',
  },
});
