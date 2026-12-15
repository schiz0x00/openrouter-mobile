/**
 * Generation detail — one request, in full.
 *
 * Most fields are required-but-nullable, so null renders as `Not reported`,
 * never a zero or blank. `total_cost` (charged to you) and
 * `upstream_inference_cost` (provider-billed) are named separately, as are
 * OpenRouter-accounted vs native token counts, which legitimately disagree.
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
  CredentialSettleAnnouncer,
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
  useScaledLineHeight,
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
  saturate,
  saturatedAdd,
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

/** Means "OpenRouter did not report this" wherever null could read as zero. */
const NOT_REPORTED = 'Not reported';

/** Stored-content equivalent: nothing was recorded. */
const NOT_RECORDED = 'Not recorded';

/** Spoken/shown when a read is paused offline and will resume on reconnect. */
const WAITING_FOR_CONNECTION =
  'Waiting for connection — will retry automatically when you are back online.';

/** One capture-failure sentence shared by the header warning and the engage-failure announcement. */
const CAPTURE_UNAVAILABLE =
  Platform.OS === 'web'
    ? 'Browser screenshots and screen-sharing cannot be blocked — stored content below can be captured.'
    : 'Screen capture could not be blocked on this device — stored content below can be captured.';

/** Real public OpenRouter pages, opened when the API cannot answer something. */
const DOCS_URL = 'https://openrouter.ai/docs/api-reference/generation/get-generation';
const LOGS_DESTINATION = 'openrouter.ai/logs';
const DOCS_DESTINATION = 'openrouter.ai/docs/api-reference/generation/get-generation';

/** All external exits go through `openExternalOrSay` so a browser-less device announces failures. */
function openLogsPage(): void {
  void openExternalOrSay(LOGS_URL, announce, LOGS_DESTINATION);
}
function openDocsPage(): void {
  void openExternalOrSay(DOCS_URL, announce, DOCS_DESTINATION);
}

/**
 * Collapse server strings landing in rows/labels to one capped line: whitespace
 * runs become one space and C0/C1/BiDi controls are stripped.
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
 * Verbatim-but-safe text: strip BiDi/C0/C1 controls only — keep line breaks,
 * no length cap. `truncate` bounds it where needed, with an honest total.
 */
function displayText(value: string | null | undefined, fallback = NOT_REPORTED): string {
  if (value === null || value === undefined) return fallback;
  const cleaned = value
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
    .trim();
  return cleaned.length === 0 ? fallback : cleaned;
}

/** Settled, error-free, and nothing stored (nullish input, empty output, no error). */
function isNothingStored(
  data: GenerationContent | undefined,
  isPending: boolean,
  isError: boolean
): boolean {
  return (
    !isPending &&
    !isError &&
    data !== undefined &&
    // Nullish: the schema allows omitting `input`.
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

/** Never truncate silently: say so, and say how much was dropped. */
function truncate(value: string, limit = 1200): { text: string; clipped: boolean; total: number } {
  if (value.length <= limit) return { text: value, clipped: false, total: value.length };
  return { text: value.slice(0, limit), clipped: true, total: value.length };
}

/** Honest clipped annotation: `… (clipped, N characters total)`. */
function clippedNote(total: number): string {
  return `… (clipped, ${formatInteger(total)} ${total === 1 ? 'character' : 'characters'} total)`;
}

/** PixelRatio font scale clamped to [1, 2] for reserved widths. */
function clampedFontScale(): number {
  const raw = PixelRatio.getFontScale();
  return Number.isFinite(raw) ? Math.min(2, Math.max(1, raw)) : 1;
}

/* ------------------------------------------------------------- primitives -- */

/** Values longer than this stack full-width instead of squeezing beside the label. */
const STACKED_VALUE_THRESHOLD = 28;

function needsStackedValue(value: string): boolean {
  return value.length > STACKED_VALUE_THRESHOLD;
}

/** Routable ids rendered stacked; the copy disclosure keys off this same list. */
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

/** Label/value pair; `unavailable` renders in the tertiary tone. Display-only (no editable input). */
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
    <View accessible accessibilityLabel={`${label}: ${value}${note ? `. ${note}` : ''}`}>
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
    <View accessible accessibilityLabel={`${label}: ${value}${note ? `. ${note}` : ''}`}>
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
  /** Depth-capped walk: `total` is a floor, not the exact length. */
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
    <View>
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
  const fontScale = clampedFontScale();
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
        {
          borderWidth: theme.hairline,
          borderRadius: theme.radius.md,
          padding: theme.spacing.md,
        },
        {
          // Failed attempts are sunken wells; the success sits on the surface.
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
 * `input` is `{prompt}` or `{messages}` (both loose objects), so detect the
 * shape at runtime; unrecognised shapes render as JSON rather than dropping.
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
 * Bounded JSON rendering: truncates long strings (e.g. base64 media) to a
 * length-naming placeholder, caps depth/output, and still counts the honest
 * unabridged total (escape-aware).Past the caps the total is a lower bound.
 */
const BOUNDED_JSON_MAX_OUTPUT = 4096;
const BOUNDED_JSON_STRING_KEEP = 200;
const BOUNDED_JSON_MAX_DEPTH = 8;

function boundedJson(value: unknown): { text: string; total: number; totalIsLowerBound: boolean } {
  let out = '';
  let total = 0;
  // Depth-capped/capped-output totals are floors, not exact lengths.
  // Circular references are known constants and do not taint the total.
  let totalIsLowerBound = false;
  const append = (s: string) => {
    total += s.length;
    if (out.length >= BOUNDED_JSON_MAX_OUTPUT) return;
    out += s.slice(0, BOUNDED_JSON_MAX_OUTPUT - out.length);
  };
  /** Exact JSON-escaped length without materialising the escaped copy. */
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
      // Mirror JSON.stringify: drop undefined/function/symbol object values.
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
    // Role gets single-line hygiene: it lands in the header line.
    const cleanedRole =
      record && typeof record.role === 'string' ? sanitizeSingleLine(record.role) : '';
    const role = cleanedRole !== '' ? cleanedRole : null;
    // Content-less records render the whole message as JSON rather than
    // fabricating an "undefined"/"null" body and dropping the payload.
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
         * Ref lands on the body Text (a real accessibility element) so focus can move to it.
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
 * Cap mounted messages: in a ScrollView each card is real native views, so a
 * hundreds-of-turns conversation pages in instead of mounting whole. The
 * total is stated; the rest is on the logs page.
 */
const MESSAGE_LIMIT = 40;

/** Android focus successor: `setAccessibilityFocus` is iOS-only there, so announce header + excerpt. */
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
  // First page mounts at once; the rest page in on demand.
  const [pages, setPages] = useState(1);
  // A different message list restarts at the first page.
  const [prevItems, setPrevItems] = useState(items);
  if (prevItems !== items) {
    setPrevItems(items);
    setPages(1);
  }
  // First page is short (8) so the reveal mounts a handful of cards.
  const visibleCount = Math.min(items.length, 8 + MESSAGE_LIMIT * (pages - 1));
  const shown = items.slice(0, visibleCount);
  const hidden = items.length - shown.length;

  // Every press arms focus to the first new message: later presses push the
  // button offscreen, the final one unmounts it. Callbacks are stable per
  // visible count so refs never churn on ordinary re-renders.
  const itemRefs = useRef<Map<number, RNText | null>>(new Map());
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
      // Platform-split focus: web DOM-focus, iOS accessibility focus, Android announce.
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
      // Focus is best-effort.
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
  // Scaled line boxes (real Text scales with type size; raw dp does not).
  // Headers stand outside the one pulsing hero; section bars stay static.
  const overlineHeight = useScaledLineHeight(theme.type.overline.lineHeight);
  const bodyStrongHeight = useScaledLineHeight(theme.type.bodyStrong.lineHeight);
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const displayHeight = useScaledLineHeight(theme.type.display.lineHeight);
  const bodyHeight = useScaledLineHeight(theme.type.body.lineHeight);
  const monoHeight = useScaledLineHeight(theme.type.mono.lineHeight);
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
          <Skeleton width="18%" height={overlineHeight} />
          <Skeleton width="85%" height={bodyStrongHeight} style={{ marginTop: theme.spacing.xs }} />
          <Skeleton width="62%" height={bodyStrongHeight} style={{ marginTop: 4 }} />
          <View style={styles.skeletonChips}>
            <Skeleton width={96} height={22} radius={theme.radius.pill} />
            <Skeleton width={64} height={22} radius={theme.radius.pill} />
            <Skeleton width={78} height={22} radius={theme.radius.pill} />
          </View>
          <Skeleton width="55%" height={bodyStrongHeight} style={{ marginTop: theme.spacing.md }} />
          <Skeleton width="45%" height={captionHeight} style={{ marginTop: theme.spacing.md }} />
          <Skeleton width="35%" height={captionHeight} style={{ marginTop: 4 }} />
          <Skeleton width="42%" height={displayHeight} style={{ marginTop: theme.spacing.xl }} />
          <Skeleton width="55%" height={captionHeight} style={{ marginTop: theme.spacing.sm }} />
          <Skeleton width="100%" height={theme.hairline} style={{ marginTop: theme.spacing.lg }} />
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              marginTop: theme.spacing.md,
              gap: theme.spacing.sm,
            }}
          >
            <Skeleton width="68%" height={monoHeight} />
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
                  <Skeleton width="38%" height={bodyHeight} />
                  <Skeleton width="22%" height={bodyHeight} />
                </View>
                <Skeleton width="80%" height={captionHeight} />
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

  // Announce the settled verdict on the pending->settled edge: these branches have no live region.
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
  // Focus/active-gated without advancing state while inactive, so a blurred mount speaks once on return.
  useEffect(() => {
    if (!tabFocused || !appActive) return;
    if (announceCopy) announce(announceCopy);
  }, [announceCopy, tabFocused, appActive]);
  // ErrorState seeds its announcement at mount, so announce a settled generic
  // error here once per kind (native only; web's alert block announces itself).
  // The kind key re-arms after a 404->500 swap in the same card instance.
  const mountAnnouncedKindRef = React.useRef<string | null>(null);
  useEffect(() => {
    // Gated without advancing the ref while inactive (see above).
    if (!tabFocused || !appActive) return;
    if (announceCopy) {
      mountAnnouncedKindRef.current = error.kind;
      return;
    }
    if (Platform.OS === 'web') return;
    // Offline already announces the paused wait.
    if (error.kind === 'offline') return;
    if (mountAnnouncedKindRef.current === error.kind) return;
    mountAnnouncedKindRef.current = error.kind;
    announce(error.message);
  }, [announceCopy, error.message, error.kind, tabFocused, appActive]);

  // Retry-After: disable Retry and wake once at the deadline to re-enable it.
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
      // Cap the sleep (setTimeout overflows past ~24.8 days); recompute on wake.
      timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [retryUntil]);
  const retryWaiting = retryUntil !== undefined && retryAfterRemainingMs(error, retryWaitNow) > 0;

  // Stacked so label + Retry cannot overflow side by side at large type.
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

  if (error.kind === 'unauthorized' && cardCopy) {
    return (
      <EmptyState
        title={cardCopy.title}
        body={cardCopy.body}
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

  // Both 403 kinds land here: on this route the management-key remedy would
  // be false (both key classes can read a generation they made).
  if (cardCopy) {
    return <EmptyState title={cardCopy.title} body={cardCopy.body} action={retryLogsAction} />;
  }

  return <ErrorState error={error} onRetry={onRetry} busy={busy} paused={paused} />;
}

/**
 * checking+error branch as a leaf owning the `useIsRevalidating` subscription,
 * so the root doesn't re-render on every credential probe.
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

  // The validated server id wins; otherwise the route id stands. On the body
  // branch below `validId` is non-null, so `generation.id` is a real string.
  const generation = useMemo<(Generation & { id: string }) | null>(() => {
    if (!rawGeneration) return null;
    const serverId = validGenerationId(rawGeneration.id) ?? validId;
    if (!serverId) return null;
    // Unchanged id: keep the query object's identity (header memo).
    return serverId !== rawGeneration.id
      ? { ...rawGeneration, id: serverId }
      : (rawGeneration as Generation & { id: string });
  }, [rawGeneration, validId]);

  // Content is lifted here so the header verdict and pull-to-refresh cover both queries.
  const contentQuery = useGenerationContent(generation?.id ?? (allowed ? validId : null));

  // A retry tapped offline pauses: say the wait once (native).
  useAnnouncePausedWaiting(query.fetchStatus, query.isPending || query.isError);

  const { refetch: refetchContent } = contentQuery;
  const onRefetchContent = useCallback(() => {
    void refetchContent();
  }, [refetchContent]);
  // One gesture refetches BOTH queries unconditionally: both can settle into
  // the same eventual-consistency 404, and refetching only the generation
  // would resurrect it over a stale "Not logged" verdict.
  const refetchBoth = useCallback(() => {
    // Refuse while either read is inside its server-named Retry-After wait.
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
  // Later of the two Retry-After deadlines, if any.
  const refreshDisabledUntil = useMemo(() => {
    const later = Math.max(
      freshnessError?.retryAfterUntil ?? 0,
      contentError?.retryAfterUntil ?? 0
    );
    return later > 0 ? later : undefined;
  }, [freshnessError, contentError]);

  const title = generation ? text(generation.model, 'Request') : 'Request';

  // checking+error is settled/retryable; bare checking is pending.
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

  // Paused record read with nothing on screen and no offline card saying it.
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
      // Either query drives the spinner; content gated on !isPending (first-load skeleton).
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

      {/* Pre-mounted empty polite region (web only): a region mounting with text
          stays silent, so it fills on the paused transition. Native uses announce(). */}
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
 * One-line header verdict from the content query. Priority: recorded error,
 * then not-logged, then nothing stored. Pending yields no verdict.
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
  // payload that is on screen below contradicts it.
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

/** Intern verdicts by value so identical verdicts keep identity (header memo). */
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
 * Reveal heavy below-fold payload after the navigation transition (raced
 * against InteractionManager + a bounded timeout, since already-focused
 * screens may never emit `transitionEnd`). Focus/foreground-gated: a reveal
 * firing while unfocused/backgrounded defers until return.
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
 * Announce the transition into the offline-paused wait, once. Native only:
 * web's pre-mounted polite regions speak it. Module-level dedupe: this hook
 * mounts twice (both queries) and both pausing together must not double-speak.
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
      // Web speaks via its polite regions.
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
 * Header card owning its copy-confirmation state locally, so a copied flip
 * re-renders only this card. Clipboard registration is unconditional.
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
  // A refused write must be visible, not only announced.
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
      for (const timer of [copiedTimer, idCopiedTimer, copyFailedTimer, idCopyFailedTimer]) {
        if (timer.current) clearTimeout(timer.current);
      }
    },
    []
  );

  // Epoch-guarded copy: registration is unconditional (the text is on the
  // clipboard), but an epoch change mid-flight clears it instead of arming
  // coverage under the new account.
  const copyWithFeedback = useCallback(
    (opts: {
      value: string;
      successMessage: string;
      successHaptic: boolean;
      setCopiedState: (value: boolean) => void;
      setFailedState: (value: boolean) => void;
      copiedTimer: { current: ReturnType<typeof setTimeout> | null };
      failedTimer: { current: ReturnType<typeof setTimeout> | null };
    }) => {
      const pressEpoch = useCredentialStore.getState().epoch;
      void Clipboard.setStringAsync(opts.value)
        .then((written) => {
          if (written === false) throw new Error('the clipboard refused the write');
          rememberCopiedText(opts.value, { persistComparator: false });
          if (useCredentialStore.getState().epoch !== pressEpoch) {
            void clearCopiedSecretNow();
            return;
          }
          if (!mountedRef.current) return;
          opts.setFailedState(false);
          opts.setCopiedState(true);
          if (opts.successHaptic) void haptics.success();
          announce(opts.successMessage);
          if (opts.copiedTimer.current) clearTimeout(opts.copiedTimer.current);
          opts.copiedTimer.current = setTimeout(() => opts.setCopiedState(false), 2200);
        })
        .catch(() => {
          if (!mountedRef.current) return;
          if (useCredentialStore.getState().epoch !== pressEpoch) return;
          if (opts.copiedTimer.current) clearTimeout(opts.copiedTimer.current);
          opts.setCopiedState(false);
          opts.setFailedState(true);
          void haptics.warning();
          announce('Copy failed — the clipboard refused the copy');
          if (opts.failedTimer.current) clearTimeout(opts.failedTimer.current);
          opts.failedTimer.current = setTimeout(() => opts.setFailedState(false), 2200);
        });
    },
    []
  );

  const onCopy = useCallback(() => {
    copyWithFeedback({
      value: buildDebugSummary(g),
      successMessage: `Debug summary copied — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`,
      successHaptic: true,
      setCopiedState: setCopied,
      setFailedState: setCopyFailed,
      copiedTimer,
      failedTimer: copyFailedTimer,
    });
  }, [copyWithFeedback, g]);

  const onCopyId = useCallback(() => {
    copyWithFeedback({
      value: g.id,
      successMessage: `Generation ID copied — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`,
      successHaptic: false,
      setCopiedState: setIdCopied,
      setFailedState: setIdCopyFailed,
      copiedTimer: idCopiedTimer,
      failedTimer: idCopyFailedTimer,
    });
  }, [copyWithFeedback, g]);

  const createdMs = g.created_at ? new Date(g.created_at).getTime() : null;
  // Date.parse rolls impossible dates to neighbours; formatTimestamp refuses them.
  const validCreated =
    createdMs !== null &&
    Number.isFinite(createdMs) &&
    !(g.created_at && hasImpossibleCalendarPrefix(g.created_at))
      ? createdMs
      : null;

  // Accent chip only when a provider was actually reported.
  const providerName = text(g.provider_name, '');

  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <Text variant="overline" tone="tertiary">
        Model
      </Text>
      {/* Selectable mono line: the stack title is the one heading. */}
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
          {/* Offset the icon onto the first text line at large type. */}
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

/** Settle skeleton; owns its fontScale subscription in this leaf. */
const ErrorSettleSkeleton = memo(function ErrorSettleSkeleton() {
  const theme = useTheme();
  const overlineHeight = useScaledLineHeight(theme.type.overline.lineHeight);
  const bodyStrongHeight = useScaledLineHeight(theme.type.bodyStrong.lineHeight);
  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <SkeletonPulse>
        <Skeleton width="40%" height={overlineHeight} />
        <Skeleton
          width="100%"
          height={bodyStrongHeight * 2}
          style={{ marginTop: theme.spacing.md }}
        />
      </SkeletonPulse>
    </Surface>
  );
});

/** Below-fold placeholder: settled header over static bars, owning its subscription. */
const BelowFoldPlaceholder = memo(function BelowFoldPlaceholder({ title }: { title: string }) {
  const theme = useTheme();
  const bodyHeight = useScaledLineHeight(theme.type.body.lineHeight);
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  return (
    <View>
      <SectionHeader title={title} />
      <Surface level="base" padding={theme.spacing.lg} style={{ gap: theme.spacing.md }}>
        {Array.from({ length: 3 }, (_, i) => (
          <View key={i} style={{ gap: 4 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
              <Skeleton width="38%" height={bodyHeight} />
              <Skeleton width="22%" height={bodyHeight} />
            </View>
            <Skeleton width="80%" height={captionHeight} />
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
  /** The generation record's own refresh failed over retained data. */
  recordIsError: boolean;
  recordFetchStatus: 'fetching' | 'paused' | 'idle';
  recordIsFetching: boolean;
  onRefetchRecord: () => void;
}) {
  const theme = useTheme();
  const online = useIsOnline();
  const heavyReady = useHeavyContentReady();
  // Ref-counted shared capture guard. Sensitive payloads wait for it to
  // settle (engaged, or failed-with-warning) instead of painting mid-flight.
  const [captureBlockedState, setCaptureBlockedState] = useState<boolean | null>(null);
  const sensitiveVisible = Boolean(
    contentData &&
    ((contentData.input !== null && contentData.input !== undefined) ||
      contentData.output?.completion ||
      contentData.output?.reasoning ||
      contentData.error)
  );
  // A fresh sensitive payload re-arms the gate.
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
    // Deadline the engage: a hung native call must not gate the payload
    // forever. On timeout settle as unavailable; release the late hold on land.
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
          // A gap (web noop, iOS recents) settles as unavailable but still ends the gate.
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

  // Staged reveal: advance one stage per frame (error history, content,
  // waterfall overflow) so one commit never mounts everything at once.
  const revealReady = heavyReady && captureSettled;
  // Below-fold cheap sections gate on heavyReady alone (no sensitive payload).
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

  // Announce on the visibility edge (not the bare heavyReady flip): content
  // landing above the reader must not be silent. A new generation id re-arms.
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

  // Long-press copies of selectable text (content, error, routing ids) aren't registered.
  const hasRoutingIds = ROUTING_ID_FIELDS.some((f) => displayText(g[f.key], '') !== '');
  const showCopyDisclosure = sensitiveVisible || hasRoutingIds;

  // Refresh failure over retained data: PartialNotice owns it (with Retry),
  // and the header FreshnessNote drops its error prop to avoid double-announce.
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

      {/* 1 — header: identity, verdict, cost, copy actions. */}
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

      {/* 2 — the failure itself; retry history defers, head stays up front. */}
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

      {/* 5–8 — cheap below-fold sections mount behind headers after the transition. */}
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

  // Absent on either side is unavailable, not zero (two absences would "agree").
  const cost = g.total_cost;
  const accountUsage = g.usage;
  const agreeState: 'agree' | 'differ' | 'unknown' =
    cost === null || cost === undefined || accountUsage === null || accountUsage === undefined
      ? 'unknown'
      : Math.abs(cost - accountUsage) < 1e-12
        ? 'agree'
        : 'differ';
  const agreeCopy = {
    agree: {
      note: 'usage — documented as equal to total_cost, and it is here',
      explain: 'Usage and total_cost match on this request.',
      doc: 'OpenRouter documents usage and total_cost as equal.',
    },
    differ: {
      note: 'usage — differs from total_cost on this request',
      explain: 'Usage differs from total_cost here — the charged cost is the first figure above.',
      doc: 'OpenRouter documents usage and total_cost as equal; usage is shown as reported, not corrected.',
    },
    unknown: {
      note: 'usage — compared with total_cost only when both were reported',
      explain: 'One figure was not reported, so the two cannot be compared.',
      doc: 'OpenRouter documents usage and total_cost as equal when both are reported.',
    },
  }[agreeState];
  const upstream = g.upstream_inference_cost;
  // Upstream cost is BYOK-only; 0/null on non-BYOK is the absent sentinel.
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
          note={agreeCopy.note}
          tone={agreeState === 'differ' ? 'warning' : 'primary'}
        />

        <Divider />

        {/* Short reading visible; depth behind the disclosure. Uncapped for large type. */}
        <Text
          variant="caption"
          tone={agreeState === 'differ' ? 'warning' : 'tertiary'}
          style={styles.explain}
        >
          {agreeCopy.explain}
        </Text>
        <Disclosure title="What OpenRouter documents">
          <Text variant="caption" tone="secondary" style={styles.explain}>
            {agreeCopy.doc}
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

/** Missing count shows a dash sighted; the wrapper label speaks "Not reported". */
function TokenTile({
  label,
  value,
  style,
}: {
  label: string;
  /** Raw count (spoken unit pluralises on it). */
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

/** Full-width total under the tiles; needs both counts reported. */
function TokenTotalField({ label, total }: { label: string; total: number | null }) {
  return (
    <Field
      label={label}
      value={total === null ? NOT_REPORTED : formatTokens(total, false)}
      unavailable={total === null}
      note={
        total === null
          ? 'A total is only shown when both counts were reported — it is not derived from a partial pair.'
          : undefined
      }
    />
  );
}

/** Saturated pair total, or null unless both counts were reported. */
function pairTotal(a: number | null | undefined, b: number | null | undefined): number | null {
  return a !== null && a !== undefined && b !== null && b !== undefined ? saturatedAdd(a, b) : null;
}

const TokenSection = memo(function TokenSection({ g }: { g: Generation }) {
  const theme = useTheme();
  const fontScale = clampedFontScale();
  const tileStyle = [styles.tokenStat, { flexBasis: 96 * fontScale }];

  const openRouterTotal = pairTotal(g.tokens_prompt, g.tokens_completion);

  const hasNativePrompt = g.native_tokens_prompt !== null && g.native_tokens_prompt !== undefined;
  const hasNativeCompletion =
    g.native_tokens_completion !== null && g.native_tokens_completion !== undefined;
  const nativeTotal = pairTotal(g.native_tokens_prompt, g.native_tokens_completion);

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
          <TokenTotalField label="Total tokens" total={openRouterTotal} />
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
              <TokenTotalField label="Total native tokens" total={nativeTotal} />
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

  const finishReasons: { label: string; value: string | null | undefined; note: string }[] = [
    { label: 'Finish reason', value: g.finish_reason, note: 'OpenRouter’s normalised value.' },
    {
      label: 'Native finish reason',
      value: g.native_finish_reason,
      note: 'The provider’s own value, verbatim. Its wording may differ from the normalised value above.',
    },
  ];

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

        {finishReasons.map(({ label, value, note }) => {
          const rendered = text(value);
          const shared = {
            label,
            value: rendered,
            unavailable: value === null || value === undefined,
            note,
          };
          return needsStackedValue(rendered) ? (
            <StackedField key={label} {...shared} />
          ) : (
            <Field key={label} {...shared} />
          );
        })}
      </Surface>
    </View>
  );
});

/* --------------------------------------------------------------- routing -- */

const RoutingSection = memo(function RoutingSection({ g }: { g: Generation }) {
  const theme = useTheme();

  const simple: {
    label: string;
    value: string | null | undefined;
    note?: string;
    cleaned: string;
  }[] = [
    { label: 'Data region', value: g.data_region, note: 'Where this request was processed.' },
    { label: 'Service tier', value: g.service_tier },
    { label: 'Router', value: g.router },
    { label: 'API type', value: g.api_type },
    { label: 'Origin', value: g.origin },
    { label: 'App', value: g.app_id === null || g.app_id === undefined ? null : String(g.app_id) },
    { label: 'Preset', value: g.preset_id },
  ].map((entry) => ({ ...entry, cleaned: text(entry.value, '') }));
  const present = simple.filter((entry) => entry.cleaned !== '');
  // Promotion is by rendered length, not field identity.
  const inlineSimple = present.filter((entry) => !needsStackedValue(entry.cleaned));
  const promotedSimple = present.filter((entry) => needsStackedValue(entry.cleaned));

  // Identifier-shaped values get the mono stacked treatment (shared list).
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
                <Field label={entry.label} value={entry.cleaned} note={entry.note} />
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
              // Verbatim path: strip controls only, cap at 900 with an honest note.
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
  // Singulars spelled out: stripping "s" would turn "fetches" into "fetche".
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
            {/* Unit in the value (not the note) so it does not float alone. */}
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

  /** Attempts vs distinct providers differ (retries of one provider ≠ fallback). */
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

  // No grouped wrapper: it would swallow each row's richer label into one stop.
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

/** Deferred payload: the resolving walk runs after the transition, not during. */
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

/** Label + ~3-line body skeleton pairs at scaled line heights. */
function ContentSkeleton({ pairs }: { pairs: number }) {
  const theme = useTheme();
  const overlineHeight = useScaledLineHeight(theme.type.overline.lineHeight);
  const bodyHeight = useScaledLineHeight(theme.type.body.lineHeight);
  return (
    <Surface level="base" padding={theme.spacing.lg}>
      <SkeletonPulse>
        {Array.from({ length: pairs * 2 }, (_, i) => {
          const isLabel = i % 2 === 0;
          return (
            <Skeleton
              key={i}
              width={isLabel ? '40%' : '100%'}
              height={isLabel ? overlineHeight : bodyHeight * 3}
              style={
                i === 0 ? undefined : { marginTop: isLabel ? theme.spacing.lg : theme.spacing.md }
              }
            />
          );
        })}
      </SkeletonPulse>
    </Surface>
  );
}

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
  const online = useIsOnline();
  // Broadened: a paused post-error retry (not pending) is also waiting.
  const offlinePending = !online && (isPending || fetchStatus === 'paused');
  useAnnouncePausedWaiting(fetchStatus, isPending || isError);

  const hasRetained = data !== undefined;
  const unavailable = error !== null && isContentUnavailable(error) && !hasRetained;
  const nothingStored = isNothingStored(data, isPending, isError);

  // Cheap shape predicate only; the resolving walk is deferred. All-null
  // output is not a payload.
  const hasPayloadShape =
    data !== undefined &&
    ((data.input !== null && data.input !== undefined) ||
      Boolean(data.output?.completion) ||
      Boolean(data.output?.reasoning));

  // One verdict per state: retained data + offline = one notice line.
  const showOfflineError = offlinePending && !hasRetained;
  const showOfflineRetained = offlinePending && hasRetained;
  const showRetainedError = error !== null && hasRetained && !showOfflineRetained;
  // Caption stands only when no offline verdict above already says it.
  const showPausedWaiting = fetchStatus === 'paused' && !showOfflineError && !showOfflineRetained;

  // Error-only payload: the error section owns it; don't leave a bare heading.
  const errorOnly =
    Boolean(data?.error) &&
    !(data?.input !== null && data?.input !== undefined) &&
    !data?.output?.completion &&
    !data?.output?.reasoning;
  const showNoticesOnly = errorOnly && (showOfflineRetained || showRetainedError);

  // Announce generic content failures on the edge (ErrorState seeds at mount).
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

      {/* Pre-mounted empty polite region, web only: fills on the paused
          transition. Native speaks through useAnnouncePausedWaiting. */}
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

      {isPending && !offlinePending ? <ContentSkeleton pairs={2} /> : null}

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

      {/* Gated on !error: the error skeleton owns the wait for error payloads. */}
      {hasPayloadShape && !heavyReady && !data?.error ? <ContentSkeleton pairs={1} /> : null}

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

/** 404/403 here means logging was off, not a retryable failure. */
function isContentUnavailable(error: ApiError): boolean {
  // Both 403 flavours count as unavailable.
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

/** Rows mounted during the push; the rest follow at heavyReady. */
const FIRST_ERROR_ROWS = 8;

const ErrorAttemptRow = memo(function ErrorAttemptRow({
  attempt,
  index,
}: {
  attempt: PreviousError;
  index: number;
}) {
  const theme = useTheme();
  const fontScale = clampedFontScale();
  const provider = text(attempt.provider_name, 'Unnamed provider');
  const truncated = useMemo(
    () => (attempt.message ? truncate(attempt.message, 900) : null),
    [attempt.message]
  );
  // Clipped suffix folds into the spoken label; selectable text stays provider-only.
  const messageLength = attempt.message?.length ?? truncated?.total ?? 0;
  const clipped = truncated?.clipped ? clippedNote(messageLength) : null;
  const visibleMessage = truncated ? `${truncated.text}${clipped ? ` ${clipped}` : ''}` : null;
  return (
    <View
      style={[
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
          // Severity follows the waterfall's statusTone mapping.
          <Chip label={sanitizeSingleLine(String(attempt.code))} tone={statusTone(attempt.code)} />
        ) : null}
      </View>
      {attempt.message && truncated ? (
        <>
          {/* Provider words only in selectable text; our annotation is the caption below. */}
          <Text variant="caption" tone="secondary" style={{ marginTop: 4 }} selectable>
            {truncated.text}
          </Text>
          {clipped ? (
            <Text variant="caption" tone="warning" style={{ marginTop: 4 }}>
              {clipped}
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

  // Verbatim path: strip controls only, then truncate(900) with its honest total.
  const messageText = displayText(
    error.message,
    'OpenRouter recorded the failure without a message.'
  );
  const messageTruncated = truncate(messageText, 900);
  const history = error.previous_errors ?? [];
  const visibleRows = heavyReady ? history.slice(0, 40) : history.slice(0, FIRST_ERROR_ROWS);
  // A null status is an absence, not "HTTP null".
  const statusText =
    error.status === null || error.status === undefined ? NOT_REPORTED : `HTTP ${error.status}`;
  const providerLabel = error.provider_name ? text(error.provider_name) : '';
  const summary = `${providerLabel ? `${providerLabel}, ` : ''}status ${
    error.status === null || error.status === undefined ? NOT_REPORTED : error.status
  }`;
  // Billing sentence only when the header charge is positive.
  const billed =
    totalCost !== null && totalCost !== undefined && Number.isFinite(totalCost) && totalCost > 0
      ? totalCost
      : null;

  return (
    <View>
      <SectionHeader title="Generation error" />
      <Surface level="base" padding={theme.spacing.lg}>
        <View style={styles.errorHead}>
          {/* Null status is neutral; reported statuses use statusTone severity. */}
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

        {/* Provider message only in selectable text; annotation below. */}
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
            {clippedNote(messageText.length)}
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

/** Plain-text digest for pasting into an issue; nulls written as `null`, never dropped. */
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
  fieldRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  fieldLabel: { flex: 1 },
  fieldValue: { textAlign: 'right' },
  explain: { marginTop: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  verdictRow: { flexDirection: 'row', alignItems: 'flex-start' },
  verdictText: { flexShrink: 1 },
  idRow: { flexDirection: 'row', alignItems: 'flex-start' },
  generationId: { flex: 1, flexShrink: 1 },
  skeletonChips: { flexDirection: 'row', gap: 8, marginTop: 12 },
  // Wraps instead of running off narrow screens (eight-digit counts).
  tokenStats: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 12 },
  tokenStat: { flexGrow: 1, flexBasis: 96, minWidth: 0 },
  attemptHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  attemptIndex: { width: 20 },
  attemptProvider: { flex: 1 },
  attemptMeta: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8 },
  attemptMetaCell: { flexShrink: 0 },
  attemptModel: { flex: 1 },
  attemptTags: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  messageHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  messageHeadRole: { flex: 1, flexShrink: 1 },
  messageHeadCount: { flexShrink: 0 },
  errorHead: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  // Visually hidden but in the a11y tree (not display:none).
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
