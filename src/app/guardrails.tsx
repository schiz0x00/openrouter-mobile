/**
 * Guardrails.
 *
 * A guardrail is the account's **policy layer**: it restricts which models,
 * providers and data regions a set of keys may reach, can cap their spend, and
 * can enforce zero-data-retention. Where a spend cap on a key limits the damage
 * *after* it happens, a guardrail is the only surface in this API that refuses
 * a request outright — so it is the reason this app is a control panel rather
 * than a dashboard.
 *
 * Three things this screen is deliberate about, each of which is a way the
 * screen could otherwise mislead:
 *
 *   1. **An allow-list and a deny-list are different facts, and so is neither.**
 *      `allowed_models: null` means "inherit OpenRouter's default" (everything
 *      permitted); `allowed_models: []` means "no model at all". Collapsing null
 *      into the empty list would turn a permissive guardrail into one that
 *      blocks all traffic, and collapsing the empty list into null would turn a
 *      lockdown into an open door. Each renders as its own explicit state.
 *   2. **A guardrail with no assignments governs nothing.** That is a different
 *      policy from one that governs every key, so the list never shows a
 *      guardrail without saying what it applies to. The assignment count is
 *      server-reported, never inferred from the keys list: collapsed cards
 *      read it from the one bulk count (`useGuardrailAssignmentCounts`,
 *      grouped by guardrail), and the per-guardrail detail lists are fetched
 *      only for the card the user expands — never 2N requests on mount.
 *   3. **The read side and the write side do not match.** A guardrail's read
 *      record carries `id` and `created_at`, which no write body accepts, and
 *      the write body takes a `name` that the read record echoes back. The
 *      editor here is typed to the write body so it cannot grow a control the
 *      route rejects — the same rule the key editor follows.
 *
 * The whole screen is Management-key-only: `/guardrails` is account-admin
 * configuration, and a regular inference key gets a 403.
 */

import { openExternal } from '../lib/external';
import { useQueryClient } from '@tanstack/react-query';
import { Stack, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  type ListRenderItem,
  type TextInput,
} from 'react-native';

import { Icon } from '../components/ui/Icon';
import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
  announce,
  Button,
  Chip,
  EmptyState,
  ErrorState,
  isOfflinePending,
  ListRow,
  NoKeyState,
  Notice,
  PartialNotice,
  RowGroup,
  Screen,
  SectionHeader,
  Segmented,
  Sheet,
  Skeleton,
  SkeletonList,
  SkeletonPulse,
  Surface,
  Text,
  TextField,
  ToggleRow,
} from '../components/ui';
import { NO_KEY_HEADLINES } from '../components/ui/States';
import {
  useAllApiKeys,
  useAssignKeys,
  useAssignMembers,
  useCreateGuardrail,
  useDeleteGuardrail,
  useGuardrailAssignmentCounts,
  useGuardrailAssignments,
  useGuardrails,
  useAllOrganizationMembers,
  useUnassignKeys,
  useUnassignMembers,
  useUpdateGuardrail,
  useWorkspaces,
  guardrailMemberAssignmentsKey,
  isAmbiguousCreateFailure,
  settleOrPaused,
} from '../hooks/queries';
import { queryKeys } from '../hooks/queryKeys';
import { KEYS_URL } from '../lib/api/capabilities';
import { useIsOnline } from '../hooks/useTabWarm';
import { ApiError, retryAfterRemainingMs, toApiError } from '../lib/api/errors';
import { fetchGuardrails } from '../lib/api/openrouter';
import type {
  ApiKey,
  ContentFilterBuiltinSlug,
  Guardrail,
  GuardrailDataRegion,
  MemberAssignment,
  OrganizationMember,
} from '../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../lib/format/dates';
import {
  decimalSeed,
  formatCap,
  formatMoney,
  NO_SPEND_CAP_LABEL,
  parseAmountInput,
} from '../lib/format/numbers';
import {
  useCan,
  useCredentialEpoch,
  useCredentialError,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
} from '../state/credential';
import type { CredentialTier } from '../lib/storage/vault';
import { haptics, useTheme } from '../theme/ThemeProvider';
import { resetCaption as keyResetCaption } from '../components/keys/keyForm';
import { memberName } from './members';

/* --------------------------------------------------------------- vocab -- */

const CAP_MODES = [
  { value: 'capped' as const, label: 'Cap it' },
  { value: 'unlimited' as const, label: 'No limit' },
] as const;

/** Debounce for picker search-count announcements. */
const SEARCH_ANNOUNCE_MS = 500;

/**
 * The reset-period caption, shared with the key editors (#0). This screen's
 * choice is spelled `none` where the key form's is `never`; mapping at the
 * call keeps the one caption from drifting into two explanations.
 */
function guardrailResetCaption(reset: ResetChoice): string {
  return keyResetCaption(reset === 'none' ? 'never' : reset);
}

/**
 * A list preview for the card's visible rows (#12): the first three entries
 * plus a count of the rest. The full enumeration still travels in the row's
 * accessibility label, so screen-reader users lose nothing — only the
 * sighted layout stops mounting a multi-kilobyte paragraph per card.
 */
function listPreview(list: readonly string[]): string {
  if (list.length <= 3) return list.join(', ');
  return `${list.slice(0, 3).join(', ')}, and ${list.length - 3} more`;
}

/** The cap with its reset period, e.g. `$100 / day`; a lifetime cap is `$100 total`. */
function formatCapWithPeriod(guardrail: Guardrail): string {
  if (!guardrail.limit_usd) return NO_SPEND_CAP_LABEL;
  // A negative stored cap is invalid server data, not a functioning cap:
  // presenting `-$5.00 / daily` would read as containment that does not exist
  // (#18). It is also excluded from the capped count and the BYOK row below.
  if (guardrail.limit_usd < 0) return 'Cap unavailable';
  const base = formatCap(guardrail.limit_usd);
  const reset = guardrail.reset_interval;
  if (reset === 'daily' || reset === 'weekly' || reset === 'monthly') return `${base} / ${reset}`;
  if (reset === null || reset === undefined) return `${base} total`;
  return `${base} / ${String(reset).replace(/_/g, ' ')}`;
}

/** Display name for a ZDR provider; the `Other` pseudo-provider reads as what it covers. */
function zdrDisplayName(provider: string): string {
  return provider === 'Other' ? 'Other providers' : provider;
}

/** Split assignment counts as words: `1 key · 2 members`, `no assignments` at zero. */
function assignmentCountsText(counts: { keyCount: number; memberCount: number } | null): string {
  if (counts === null) return 'assignments unknown';
  const parts: string[] = [];
  if (counts.keyCount > 0)
    parts.push(`${counts.keyCount} ${counts.keyCount === 1 ? 'key' : 'keys'}`);
  if (counts.memberCount > 0)
    parts.push(`${counts.memberCount} ${counts.memberCount === 1 ? 'member' : 'members'}`);
  return parts.length > 0 ? parts.join(' · ') : 'no assignments';
}

/** Zero-counts entry with a stable identity, so known-zero cards keep their memo. */
const ZERO_ASSIGNMENT_COUNTS: { keyCount: number; memberCount: number } = {
  keyCount: 0,
  memberCount: 0,
};

const RESET_OPTIONS = [
  { value: 'daily' as const, label: 'Daily' },
  { value: 'weekly' as const, label: 'Weekly' },
  { value: 'monthly' as const, label: 'Monthly' },
  { value: 'none' as const, label: 'No reset' },
] as const;

type ResetChoice = (typeof RESET_OPTIONS)[number]['value'];
const RESET_TO_API: Record<ResetChoice, 'daily' | 'weekly' | 'monthly' | null> = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
  none: null,
};

const REGION_OPTIONS: readonly { value: GuardrailDataRegion; label: string }[] = [
  { value: 'global', label: 'Global' },
  { value: 'us', label: 'US' },
  { value: 'europe', label: 'Europe' },
];

/**
 * The built-in content filters, with the consequence each one has stated. The
 * slugs are a closed enum in the spec, so this table is exhaustive and a
 * server-side addition is a type error rather than a silently missing toggle.
 */
const BUILTIN_FILTERS: readonly {
  slug: ContentFilterBuiltinSlug;
  label: string;
  body: string;
}[] = [
  {
    slug: 'email',
    label: 'Email addresses',
    body: 'Redact or block addresses in prompts and completions.',
  },
  { slug: 'phone', label: 'Phone numbers', body: 'Redact or block telephone numbers.' },
  {
    slug: 'ssn',
    label: 'Social security numbers',
    body: 'Redact or block US social security numbers.',
  },
  {
    slug: 'credit-card',
    label: 'Credit card numbers',
    body: 'Redact or block payment card numbers.',
  },
  { slug: 'ip-address', label: 'IP addresses', body: 'Redact or block IP addresses.' },
  {
    slug: 'secrets',
    label: 'Secrets and credentials',
    body: 'Redact or block API keys, tokens and private keys.',
  },
  { slug: 'person-name', label: 'Personal names', body: 'Redact or block personal names.' },
  { slug: 'address', label: 'Postal addresses', body: 'Redact or block postal addresses.' },
  {
    slug: 'regex-prompt-injection',
    label: 'Prompt injection',
    body: 'The only builtin with a scan scope: it can read the user turn alone, or every message including the system prompt.',
  },
];

/* -------------------------------------------------------------- helpers -- */

/** A tri-state boolean. Absent is *not* false — it inherits the default. */
function triState(value: boolean | null | undefined): 'on' | 'off' | 'unset' {
  if (value === true) return 'on';
  if (value === false) return 'off';
  return 'unset';
}

function triStateWord(value: boolean | null | undefined): string {
  const state = triState(value);
  return state === 'on' ? 'On' : state === 'off' ? 'Off' : 'Not set';
}

/**
 * The three states an allow/deny list can be in, kept distinct because they
 * mean opposite things.
 *
 *   - `null`  — inherit OpenRouter's default, which permits everything
 *   - `[]`    — an empty list, which permits nothing
 *   - non-empty — exactly these entries
 */
function listState(list: string[] | null | undefined): {
  label: string;
  tone: 'neutral' | 'accent' | 'danger';
  body: string;
  /** One-line form for the card's fact rows — the semantics, without the essay. */
  short: string;
} {
  if (list === null || list === undefined) {
    return {
      label: 'Default',
      tone: 'neutral',
      body: 'OpenRouter decides — this guardrail does not restrict this.',
      short: 'OpenRouter default — not restricted here.',
    };
  }
  if (list.length === 0) {
    return {
      label: 'None',
      tone: 'danger',
      body: 'The list is empty, so nothing is permitted. This is not the same as leaving it unset.',
      short: 'Empty — nothing permitted.',
    };
  }
  return {
    label: `${list.length}`,
    tone: 'accent',
    body: 'Only the listed entries are permitted.',
    short: 'Only the listed entries are permitted.',
  };
}

/** One read-only list, stated in full for the editor's web-managed section. */
function describeList(label: string, list: string[] | null | undefined): string {
  const state = listState(list);
  if (list === null || list === undefined) return `${label}: ${state.body}`;
  if (list.length === 0) return `${label}: ${state.body}`;
  return `${label}: ${list.join(', ')}`;
}

function filterActionLabel(guardrail: Guardrail, slug: ContentFilterBuiltinSlug): string {
  const entry = guardrail.content_filter_builtins?.find((f) => f.slug === slug);
  if (!entry) return 'Off';
  return entry.action.charAt(0).toUpperCase() + entry.action.slice(1);
}

/**
 * The per-provider zero-data-retention flags, in a fixed order.
 *
 * These five are the authority. `enforce_zdr` is deprecated on the wire, and
 * `guardrailSchema` still carries it, so a card that read only that field
 * reported "ZDR enforced" for a guardrail whose master value had been copied
 * to all five providers and since diverged on two of them — and reported
 * "ZDR off" for one where the master was never set but OpenAI was.
 */
const ZDR_PROVIDERS = ['OpenAI', 'Anthropic', 'Google', 'xAI', 'Other'] as const;

const ZDR_FIELD: Record<(typeof ZDR_PROVIDERS)[number], keyof Guardrail> = {
  OpenAI: 'enforce_zdr_openai',
  Anthropic: 'enforce_zdr_anthropic',
  Google: 'enforce_zdr_google',
  xAI: 'enforce_zdr_xai',
  Other: 'enforce_zdr_other',
};

function zdrProviders(guardrail: Guardrail): string[] {
  return ZDR_PROVIDERS.filter((provider) => guardrail[ZDR_FIELD[provider]] === true);
}

type ZdrProvider = (typeof ZDR_PROVIDERS)[number];

/** The seed each per-provider toggle starts from: field === true, nothing else. */
function zdrSeed(guardrail: Guardrail | null): Record<ZdrProvider, boolean> {
  return {
    OpenAI: guardrail?.enforce_zdr_openai === true,
    Anthropic: guardrail?.enforce_zdr_anthropic === true,
    Google: guardrail?.enforce_zdr_google === true,
    xAI: guardrail?.enforce_zdr_xai === true,
    Other: guardrail?.enforce_zdr_other === true,
  };
}

const ZDR_TEST_ID: Record<ZdrProvider, string> = {
  OpenAI: 'zdr-openai',
  Anthropic: 'zdr-anthropic',
  Google: 'zdr-google',
  xAI: 'zdr-xai',
  Other: 'zdr-other',
};

function guardrailSummary(
  guardrail: Guardrail,
  counts: { keyCount: number; memberCount: number } | null
): string {
  const parts: string[] = [];
  const capWithPeriod = formatCapWithPeriod(guardrail);
  parts.push(
    capWithPeriod === NO_SPEND_CAP_LABEL
      ? 'No spend cap'
      : capWithPeriod === 'Cap unavailable'
        ? 'Cap unavailable'
        : `${capWithPeriod} cap`
  );
  const zdr = zdrProviders(guardrail);
  if (zdr.length === ZDR_PROVIDERS.length) parts.push('ZDR on for every listed provider');
  else if (zdr.length > 0) parts.push(`ZDR for ${zdr.map(zdrDisplayName).join(', ')}`);
  parts.push(assignmentCountsText(counts));
  return parts.join(' · ');
}

/**
 * The `FlatList` key extractor, hoisted to module scope so the list never
 * receives a new extractor identity on re-render — a recreated extractor
 * makes `VirtualizedList` re-key its cells for nothing.
 */
const guardrailKeyExtractor = (guardrail: Guardrail): string => guardrail.id;

/**
 * Move accessibility/DOM focus to a freshly mounted region (#24): iOS
 * `setAccessibilityFocus` on the node (a plain View is a no-op there, so
 * callers pass accessible/header hosts or real inputs), web `.focus()`.
 * Android is a no-op — `setAccessibilityFocus` is an empty stub there and
 * the accompanying `announce()` call orients TalkBack instead. Mirrors the
 * BYOK screen's helper.
 */
function focusAccessibilityNode(node: unknown): void {
  if (node == null) return;
  try {
    if (Platform.OS === 'ios') {
      const handle = findNodeHandle(node as never);
      const target = handle ?? node;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else if (Platform.OS === 'web') {
      const focusable = node as { focus?: () => void };
      focusable.focus?.();
    }
  } catch {
    // Test renderer / detached node: focus is best-effort only.
  }
}

/**
 * Card-shaped loading skeleton (#3): a collapsed guardrail card is a few
 * hundred points tall, so `SkeletonList`'s 66pt ListRow rows made the first
 * fold jump when data landed on slow connections. Mirrors the collapsed
 * card's anatomy: header lines, workspace lines, the Edit/Show-details
 * button row and the created/delete footer.
 */
function GuardrailCardSkeletons({ count = 2 }: { count?: number }) {
  const theme = useTheme();
  return (
    <SkeletonPulse>
      <View style={{ gap: theme.spacing.sm }}>
        {Array.from({ length: count }).map((_, index) => (
          <Surface
            key={index}
            level="base"
            testID="guardrail-card-skeleton"
            style={{ minHeight: 290, paddingVertical: theme.spacing.md, gap: theme.spacing.sm }}
          >
            <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.xxs }}>
              <Skeleton width="55%" height={theme.type.body.lineHeight} />
              <Skeleton width="75%" height={theme.type.caption.lineHeight} />
            </View>
            <View style={{ paddingHorizontal: theme.spacing.lg, gap: 2 }}>
              <Skeleton width="45%" height={theme.type.caption.lineHeight} />
              <Skeleton width="30%" height={theme.type.caption.lineHeight} />
            </View>
            <View
              style={{
                paddingHorizontal: theme.spacing.lg,
                flexDirection: 'row',
                gap: 10,
                marginTop: theme.spacing.sm,
              }}
            >
              <Skeleton width={84} height={36} radius={theme.radius.md} />
              <Skeleton width={110} height={36} radius={theme.radius.md} />
            </View>
            <View
              style={{ paddingHorizontal: theme.spacing.lg, gap: 2, marginTop: theme.spacing.sm }}
            >
              <Skeleton width="35%" height={theme.type.caption.lineHeight} />
              <Skeleton width={120} height={36} radius={theme.radius.md} />
            </View>
          </Surface>
        ))}
      </View>
    </SkeletonPulse>
  );
}

/* ------------------------------------------------- sheet subsections -- */
/*
 * Memoized sheet subtrees (#10). The form's state lives at the sheet root, so
 * every keystroke in the name field used to re-render the five ZDR toggles,
 * the region chips and the read-only join of the allowed lists — identical
 * output, dozens of allocations. Each subtree below takes only stable
 * callbacks and values whose identity changes only when that subtree's own
 * facts change, so a keystroke elsewhere bails out of all three.
 */

/** One ZDR switch with a stable handler (the BYOK `ProviderRow` pattern). */
const ZdrToggleRow = memo(function ZdrToggleRow({
  provider,
  value,
  disabled,
  onToggleProvider,
}: {
  provider: ZdrProvider;
  value: boolean;
  disabled: boolean;
  onToggleProvider: (provider: ZdrProvider, next: boolean) => void;
}) {
  const handleToggle = useCallback(
    (next: boolean) => onToggleProvider(provider, next),
    [provider, onToggleProvider]
  );
  return (
    <ToggleRow
      testID={ZDR_TEST_ID[provider]}
      label={zdrDisplayName(provider)}
      accessibilityLabel={`Zero data retention for ${zdrDisplayName(provider)} where supported`}
      value={value}
      onToggle={handleToggle}
      disabled={disabled}
    />
  );
});

/** The whole per-provider ZDR section; bails out unless a toggle/pending flips. */
const ZdrSection = memo(function ZdrSection({
  values,
  disabled,
  onToggleProvider,
  onSetAll,
}: {
  values: Record<ZdrProvider, boolean>;
  disabled: boolean;
  onToggleProvider: (provider: ZdrProvider, next: boolean) => void;
  onSetAll: () => void;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text variant="overline" tone="tertiary">
        ZDR where supported
      </Text>
      <Text variant="caption" tone="tertiary">
        Zero data retention is enforced per provider, and only where that provider supports it — a
        provider that cannot honour ZDR is not covered by these toggles.
      </Text>
      {/* The five toggles sit in one grouped surface (#4, the BYOK
          Behaviour stack): bare inset rows painted one square pressed slab
          with no boundary between them. "Set all" stays outside the group. */}
      <RowGroup>
        {ZDR_PROVIDERS.map((provider) => (
          <ZdrToggleRow
            key={provider}
            provider={provider}
            value={values[provider]}
            disabled={disabled}
            onToggleProvider={onToggleProvider}
          />
        ))}
      </RowGroup>
      <Button
        label="Set all providers"
        variant="ghost"
        size="sm"
        onPress={onSetAll}
        disabled={disabled}
        style={{ alignSelf: 'flex-start' }}
        accessibilityHint="Turns zero data retention on for every provider listed"
      />
    </View>
  );
});

/** The BYOK-in-budgets switch alone, so name keystrokes do not rebuild it. */
const ByokToggleRow = memo(function ByokToggleRow({
  value,
  detail,
  disabled,
  onToggle,
}: {
  value: boolean;
  detail?: string;
  disabled: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    // Its own single-row group (#4): the same grouped surface as any other
    // toggle stack, never a bare row floating between sections.
    <RowGroup>
      <ToggleRow
        testID="include-byok-in-budgets"
        label="Count BYOK spend toward guardrail budgets — applies when a cap is set"
        detail={detail}
        value={value}
        onToggle={onToggle}
        disabled={disabled}
      />
    </RowGroup>
  );
});

/** One region chip with a stable press handler and a contextual label (#22). */
const RegionToggleChip = memo(function RegionToggleChip({
  label,
  value,
  active,
  disabled,
  onToggle,
}: {
  label: string;
  value: GuardrailDataRegion;
  active: boolean;
  disabled: boolean;
  onToggle: (region: GuardrailDataRegion) => void;
}) {
  const handlePress = useCallback(() => onToggle(value), [onToggle, value]);
  return (
    <Chip
      label={label}
      tone={active ? 'accent' : 'neutral'}
      selected={active}
      disabled={disabled}
      onPress={handlePress}
      accessibilityLabel={`Data region ${label}`}
    />
  );
});

/**
 * The data-region selector and its captions (#8, #10). The unknown-region
 * caption names only the still-selected unknown regions — the ones the draft
 * will actually save — not every seeded future region.
 */
const RegionChips = memo(function RegionChips({
  regions,
  unknownSeedRegions,
  seedRawRegions,
  disabled,
  onToggleRegion,
}: {
  regions: readonly GuardrailDataRegion[];
  unknownSeedRegions: readonly string[];
  seedRawRegions: readonly GuardrailDataRegion[] | null;
  disabled: boolean;
  onToggleRegion: (region: GuardrailDataRegion) => void;
}) {
  const selectedUnknownRegions = unknownSeedRegions.filter((region) =>
    regions.includes(region as GuardrailDataRegion)
  );
  const lockdownSeed = Array.isArray(seedRawRegions) && seedRawRegions.length === 0;
  return (
    <Field
      label="Data regions"
      hint={
        lockdownSeed
          ? "Leaving every region off keeps this guardrail's lockdown — no region is permitted — until you select a region. Selecting a subset restricts where data may be processed."
          : "Leaving every region off means OpenRouter's default, which permits any region. Selecting a subset restricts where data may be processed."
      }
    >
      <View style={styles.chipRow}>
        {REGION_OPTIONS.map((option) => (
          <RegionToggleChip
            key={option.value}
            label={option.label}
            value={option.value}
            active={regions.includes(option.value)}
            disabled={disabled}
            onToggle={onToggleRegion}
          />
        ))}
        {unknownSeedRegions.map((region) => (
          <RegionToggleChip
            key={region}
            label={region}
            value={region as GuardrailDataRegion}
            active={regions.includes(region as GuardrailDataRegion)}
            disabled={disabled}
            onToggle={onToggleRegion}
          />
        ))}
      </View>
      {selectedUnknownRegions.length > 0 ? (
        <Text variant="caption" tone="tertiary">
          {`Also permits region${selectedUnknownRegions.length === 1 ? '' : 's'} not listed above: ${selectedUnknownRegions.join(', ')}. Turn one off to remove it.`}
        </Text>
      ) : null}
      {regions.length === 0 ? (
        <Text variant="caption" tone="tertiary">
          {lockdownSeed
            ? 'No region permitted — nothing is permitted. This guardrail currently permits no data region at all; selecting one lifts that lockdown.'
            : 'No region selected — OpenRouter’s default applies.'}
        </Text>
      ) : null}
    </Field>
  );
});

/**
 * The web-managed fields, stated in full. Depends only on the snapshot the
 * sheet opened with, so it renders once per open instead of re-joining
 * multi-kilobyte lists on every keystroke (#10).
 */
const ReadOnlyLists = memo(function ReadOnlyLists({ existing }: { existing: Guardrail }) {
  const theme = useTheme();
  return (
    <>
      <Text variant="overline" tone="tertiary">
        Read-only here
      </Text>
      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="caption" tone="secondary">
          {describeList('Allowed models', existing.allowed_models)}
        </Text>
        {existing.ignored_models && existing.ignored_models.length > 0 ? (
          <Text variant="caption" tone="secondary">
            {describeList('Ignored models', existing.ignored_models)}
          </Text>
        ) : null}
        <Text variant="caption" tone="secondary">
          {describeList('Allowed providers', existing.allowed_providers)}
        </Text>
        {existing.ignored_providers && existing.ignored_providers.length > 0 ? (
          <Text variant="caption" tone="secondary">
            {describeList('Ignored providers', existing.ignored_providers)}
          </Text>
        ) : null}
        <Text variant="caption" tone="secondary">
          {`Free-model training: ${triStateWord(existing.enable_free_model_training)}`}
        </Text>
        <Text variant="caption" tone="secondary">
          {`Paid-model training: ${triStateWord(existing.enable_paid_model_training)}`}
        </Text>
        <Text variant="caption" tone="secondary">
          {`Free-model publication: ${triStateWord(existing.enable_free_model_publication)}`}
        </Text>
        {existing.content_filter_builtins && existing.content_filter_builtins.length > 0 ? (
          <Text variant="caption" tone="secondary">
            {`Built-in content filters: ${existing.content_filter_builtins
              .map((entry) => {
                const known = BUILTIN_FILTERS.find((filter) => filter.slug === entry.slug);
                const scope = entry.scan_scope ? `, ${entry.scan_scope.replace(/_/g, ' ')}` : '';
                return `${known?.label ?? entry.slug} (${filterActionLabel(existing, entry.slug)}${scope})`;
              })
              .join(', ')}`}
          </Text>
        ) : null}
        {existing.content_filters && existing.content_filters.length > 0 ? (
          <Text variant="caption" tone="secondary">
            {`${existing.content_filters.length} custom content ${
              existing.content_filters.length === 1 ? 'filter' : 'filters'
            }`}
          </Text>
        ) : null}
      </View>
    </>
  );
});

/* ---------------------------------------------------------------- sheet -- */

/**
 * The create/edit sheet.
 *
 * It only ever builds a **write** body, and the cap is a mode choice rather
 * than a numeric field: `limit_usd: null` is "unlimited" and `0` is also read
 * as unlimited, so a field that could be left blank or zeroed would be a
 * control whose two natural states mean the same thing.
 */
function GuardrailSheet({
  visible,
  onClose,
  existing,
  returnFocusRef,
  returnFocusLabel,
}: {
  visible: boolean;
  /** Success passes the saved record; a plain close passes nothing. */
  onClose: (saved?: Guardrail) => void;
  existing: Guardrail | null;
  /**
   * The invoker that opened this sheet (the card's Edit button), copied
   * into a ref by the screen at open time from its per-guardrail invoker
   * map. `Sheet` returns accessibility focus to it on dismiss — including
   * the discard-confirmation close path, which reaches the same `onClose`.
   */
  returnFocusRef?: React.RefObject<unknown>;
  /** Spoken name for the invoker, e.g. `Edit Production`. */
  returnFocusLabel?: string;
}) {
  const theme = useTheme();
  const tier = useCredentialTier();
  const create = useCreateGuardrail(tier);
  const update = useUpdateGuardrail(tier);
  const pending = create.isPending || update.isPending;

  // Server-named Retry-After (#20): the sheet renders ErrorState without its
  // own retry button, so the wait must gate the real Create/Save. The sheet
  // owns a 1s tick because ErrorState's countdown interval re-renders only
  // itself.
  const [retryWaitNow, setRetryWaitNow] = useState(() => Date.now());
  const sheetError = (create.error ?? update.error) as ApiError | null;
  const retryRemainingMs = sheetError ? retryAfterRemainingMs(sheetError, retryWaitNow) : 0;
  const retryWaiting = retryRemainingMs > 0;
  useEffect(() => {
    if (!retryWaiting) return;
    const id = setInterval(() => setRetryWaitNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [sheetError, retryWaiting]);
  // Ambiguous create failure (#19): the request may have landed, so Create
  // stays disabled until the sheet is closed/reopened (the remount clears
  // the mutation error) — a warning above a live Create button left the
  // duplicate-minting retry one tap away.
  const createApiError = create.error as ApiError | null;
  const ambiguousCreateError =
    !existing && createApiError && isAmbiguousCreateFailure(createApiError) ? createApiError : null;

  // Focus management (#24): the discard confirmation replaces the form, so
  // the pressed control unmounts and web/SR focus drops to the body.
  // `pendingFocusRef` names the region to land on once the confirmation (or
  // the restored form) has mounted — refs are set after commit, so focusing
  // synchronously in the handler would miss.
  const confirmHeadingRef = useRef<View>(null);
  const nameInputRef = useRef<TextInput | null>(null);
  const pendingFocusRef = useRef<'confirm' | 'name' | null>(null);

  // Mount-time seed constants (#13). The sheet is keyed by guardrail id, so
  // `existing` is the snapshot captured when the editor opened; a background
  // refetch behind the modal never re-seeds it. Submit compares against these
  // constants and omits every field the user did not actually change, so a
  // concurrent web edit (a tightened cap, a new description) is never silently
  // reverted by stale values travelling with an unrelated rename.
  const seedName = existing?.name ?? '';
  const seedDescription = existing?.description ?? '';
  const seedCapMode: 'unlimited' | 'capped' = existing?.limit_usd ? 'capped' : 'unlimited';
  const [name, setName] = useState(seedName);
  const [description, setDescription] = useState(seedDescription);
  const [capMode, setCapMode] = useState<'unlimited' | 'capped'>(seedCapMode);
  const seedCapText = existing?.limit_usd ? decimalSeed(existing.limit_usd) : '';
  const [capText, setCapText] = useState(seedCapText);
  // A negative stored cap is invalid server data the amount parser rightly
  // rejects. Treating it like the unknown-reset case — read-only in effect:
  // the pair is omitted while untouched, and only an explicit No-limit switch
  // (or retyping a valid cap) carries a cap change — keeps an unrelated rename
  // saveable instead of opening the sheet with a silently disabled Save.
  const negativeCapSeed =
    existing !== null && typeof existing.limit_usd === 'number' && existing.limit_usd < 0;
  const seedReset: ResetChoice =
    existing?.reset_interval === 'daily' ||
    existing?.reset_interval === 'weekly' ||
    existing?.reset_interval === 'monthly'
      ? existing.reset_interval
      : 'none';
  const [reset, setReset] = useState<ResetChoice>(seedReset);
  // Per-provider ZDR, seeded from each `enforce_zdr_*` field itself — never
  // from the deprecated master. `enforce_zdr` is copied into all five fields
  // when the server receives it, so it is stale the moment one provider
  // diverges; the cards read the five, and so does this form. Each provider
  // tracks its own touched flag: submit sends only the fields that changed,
  // and never the master alongside them (the master would overwrite every
  // field the request did not name). The master is neither read nor written.
  const seedZdr = useMemo(() => zdrSeed(existing), [existing]);
  const [zdrValues, setZdrValues] = useState<Record<ZdrProvider, boolean>>(seedZdr);
  const [zdrTouched, setZdrTouched] = useState<Record<ZdrProvider, boolean>>({
    OpenAI: false,
    Anthropic: false,
    Google: false,
    xAI: false,
    Other: false,
  });
  // `include_byok_in_budgets` is tri-state on the read side (null = unset,
  // inheriting the account default). The toggle shows the boolean reading
  // (`=== true`), but the field is sent only when touched, so an untouched
  // editor preserves the null instead of silently writing false over it.
  const seedByok = existing?.include_byok_in_budgets === true;
  const seedByokTriState = triState(existing?.include_byok_in_budgets);
  const [includeByok, setIncludeByok] = useState(seedByok);
  const [byokTouched, setByokTouched] = useState(false);
  // `allowed_data_regions` keeps the server's null-vs-[] distinction raw:
  // null is "unset — OpenRouter's default permits any region" and [] is a
  // lockdown permitting nothing. Collapsing both into [] (then always
  // submitting null for an empty selection) silently lifted a web-created
  // lockdown on any save, rename included. The seed list is only the
  // *display* selection; submission compares against it as a set (like ZDR /
  // include_byok touched-only fields) and omits the field when unchanged, so
  // an untouched PATCH preserves [] or null exactly as stored. Net-zero
  // toggling on a [] seed therefore preserves the lockdown (fail-closed).
  const seedRawRegions = existing?.allowed_data_regions ?? null;
  const seedRegions = seedRawRegions ?? [];
  const [regions, setRegions] = useState<GuardrailDataRegion[]>(seedRegions);
  // An unknown (future) reset cadence arrives verbatim via the open enum.
  // Seeding it as 'none' would PATCH reset_interval: null on any unrelated
  // edit, silently converting it to a lifetime cap — so a capped-unknown
  // editor shows the cadence read-only, disables cap/reset editing, and
  // omits the limit/reset pair unless the user deliberately switches to
  // No limit (which still sends the null pair as an explicit clear).
  const existingReset = existing?.reset_interval ?? null;
  const unknownReset =
    existing !== null &&
    existingReset !== null &&
    existingReset !== 'daily' &&
    existingReset !== 'weekly' &&
    existingReset !== 'monthly' &&
    existing.limit_usd !== null &&
    existing.limit_usd !== undefined &&
    existing.limit_usd !== 0
      ? existingReset
      : null;
  // Validation errors stay quiet until the field is touched — a freshly
  // opened create sheet must not greet the user with "needs a name".
  const [nameTouched, setNameTouched] = useState(false);
  const [capTouched, setCapTouched] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    focusAccessibilityNode(target === 'confirm' ? confirmHeadingRef.current : nameInputRef.current);
  }, [confirmingDiscard]);

  // The form is seeded from `existing` as *initial* state rather than being
  // synced by an effect. The parent gives this component a `key` that changes
  // with the guardrail being edited (and, for create, with every open), so
  // opening a different guardrail — or creating a second one — remounts it
  // with fresh state: no cascading render, no stale fields or errors, and
  // no window where the form shows the previous guardrail's values.

  const changeName = useCallback(
    (text: string) => {
      if (pending) return;
      setName(text);
      setNameTouched(true);
    },
    [pending]
  );

  const changeDescription = useCallback(
    (text: string) => {
      if (pending) return;
      setDescription(text);
    },
    [pending]
  );

  const changeCapText = useCallback(
    (text: string) => {
      if (pending) return;
      setCapText(text);
      setCapTouched(true);
    },
    [pending]
  );

  const changeCapMode = useCallback(
    (mode: 'unlimited' | 'capped') => {
      if (pending) return;
      setCapMode(mode);
      if (mode === 'capped') setCapTouched(true);
    },
    [pending]
  );

  const changeReset = useCallback(
    (next: ResetChoice) => {
      if (pending) return;
      setReset(next);
    },
    [pending]
  );

  const toggleZdrProvider = useCallback(
    (provider: ZdrProvider, next: boolean) => {
      if (pending) return;
      setZdrValues((current) => ({ ...current, [provider]: next }));
      setZdrTouched((current) => ({ ...current, [provider]: true }));
    },
    [pending]
  );

  // "Set all" only moves the local toggles; submit then sends the five
  // per-provider fields that changed — never the master shortcut.
  const setAllZdr = useCallback(() => {
    if (pending) return;
    setZdrValues({ OpenAI: true, Anthropic: true, Google: true, xAI: true, Other: true });
    setZdrTouched({ OpenAI: true, Anthropic: true, Google: true, xAI: true, Other: true });
  }, [pending]);

  const toggleByok = useCallback(
    (next: boolean) => {
      if (pending) return;
      setIncludeByok(next);
      setByokTouched(true);
    },
    [pending]
  );

  const parsedCap = useMemo(() => parseAmountInput(capText), [capText]);
  const rawNameError = name.trim().length === 0 ? 'A guardrail needs a name.' : null;
  const rawCapError =
    capMode === 'capped' &&
    !(negativeCapSeed && capText === seedCapText) &&
    (parsedCap === null || parsedCap <= 0)
      ? 'Enter a cap above $0, or choose No limit.'
      : null;
  const nameError = nameTouched ? rawNameError : null;
  const capError = capTouched ? rawCapError : null;
  // Validation does NOT disable the submit button (#23): a fresh create sheet
  // with an untouched empty name used to show a dimmed button and no reason
  // anywhere — neither sighted nor screen-reader users could learn why, and
  // the disabled button could never fire the submit that would reveal it.
  // The button stays pressable (only a pending save disables it); submit
  // marks the fields touched and announces the first error instead.

  const toggleRegion = useCallback(
    (region: GuardrailDataRegion) => {
      if (pending) return;
      setRegions((current) =>
        current.includes(region) ? current.filter((r) => r !== region) : [...current, region]
      );
    },
    [pending]
  );

  // Dirty = any field differs from its seed. Close attempts (scrim, X,
  // Android back, Cancel) route through `attemptClose`, which asks first
  // instead of silently dropping a half-typed edit.
  const regionsChanged =
    regions.length !== seedRegions.length ||
    regions.some((region) => !seedRegions.includes(region));
  // The BYOK tri-state only *changed* when the toggle leaves the seed state:
  // an unset (null) seed toggled on changed it, but toggled back off is unset
  // again — never an explicit false. Sending that false would overwrite the
  // account default with a hard setting the user never chose.
  const byokChanged =
    byokTouched && (seedByokTriState === 'unset' ? includeByok === true : includeByok !== seedByok);
  const isDirty =
    name !== seedName ||
    description !== seedDescription ||
    capMode !== seedCapMode ||
    capText !== seedCapText ||
    reset !== seedReset ||
    regionsChanged ||
    ZDR_PROVIDERS.some(
      (provider) => zdrTouched[provider] && zdrValues[provider] !== seedZdr[provider]
    ) ||
    byokChanged;

  const attemptClose = useCallback(() => {
    if (pending) return;
    // While dirty, *every* close attempt (X, scrim, Android back, Cancel)
    // only arms the confirmation — a second press must never fall through to
    // onClose and discard behind the confirmation's back. Only the explicit
    // Discard button closes a dirty editor.
    if (isDirty) {
      pendingFocusRef.current = 'confirm';
      setConfirmingDiscard(true);
      announce('Confirm discarding this guardrail?');
      return;
    }
    onClose();
  }, [pending, isDirty, onClose]);

  const submit = useCallback(() => {
    if (pending) return;
    // A press with a validation error reveals it instead of doing nothing
    // (#23, the BYOK workspace-error pattern): mark the offending fields
    // touched so their errors render, and announce the first one.
    if (rawNameError || rawCapError) {
      if (rawNameError) setNameTouched(true);
      if (rawCapError) setCapTouched(true);
      announce(rawNameError ?? rawCapError ?? '');
      return;
    }
    // Ambiguous create (#19) and server-named Retry-After (#20) gate the
    // real submit, not just the button: both disable it above, and this
    // keeps a press that lands anyway (keyboard activation racing a
    // re-render) from minting a duplicate or firing inside the wait.
    if (ambiguousCreateError || retryWaiting) return;
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    const isEdit = existing !== null;
    // The cap pair travels together, and only when the cap actually changed
    // (#13): mode, amount text or reset period versus the mount seeds. An
    // untouched pair is omitted so a concurrent web edit to the cap is never
    // reverted by this snapshot. The two forced omissions stay: a capped
    // guardrail whose reset cadence this app does not know, and a negative
    // stored cap still standing verbatim in the field (its reset picker is
    // disabled in that state, #18) — unless the user deliberately chose
    // No limit, which sends the null pair as an explicit clear.
    const capChanged = capMode !== seedCapMode || capText !== seedCapText || reset !== seedReset;
    const omitCapPair =
      isEdit &&
      (!capChanged ||
        (unknownReset !== null && capMode === 'capped') ||
        (negativeCapSeed && capText === seedCapText && capMode === 'capped'));
    const body = {
      // Unchanged name/description are omitted on edit for the same reason
      // as the cap pair (#13). On create both always travel: the name is the
      // record's identity, and an empty description travels as an explicit
      // null.
      ...(isEdit && trimmedName === seedName ? {} : { name: trimmedName }),
      ...(isEdit && trimmedDescription === seedDescription
        ? {}
        : { description: trimmedDescription || null }),
      ...(omitCapPair
        ? {}
        : {
            limit_usd: capMode === 'capped' ? parsedCap : null,
            reset_interval: capMode === 'capped' ? RESET_TO_API[reset] : null,
          }),
      // Only the per-provider ZDR fields the user actually changed. The
      // deprecated master `enforce_zdr` is never sent: present, it is copied
      // into every per-provider field the request did not name, so sending
      // it (or sending unchanged fields unconditionally) would overwrite
      // settings this edit never touched.
      ...(zdrTouched.OpenAI && zdrValues.OpenAI !== seedZdr.OpenAI
        ? { enforce_zdr_openai: zdrValues.OpenAI }
        : {}),
      ...(zdrTouched.Anthropic && zdrValues.Anthropic !== seedZdr.Anthropic
        ? { enforce_zdr_anthropic: zdrValues.Anthropic }
        : {}),
      ...(zdrTouched.Google && zdrValues.Google !== seedZdr.Google
        ? { enforce_zdr_google: zdrValues.Google }
        : {}),
      ...(zdrTouched.xAI && zdrValues.xAI !== seedZdr.xAI
        ? { enforce_zdr_xai: zdrValues.xAI }
        : {}),
      ...(zdrTouched.Other && zdrValues.Other !== seedZdr.Other
        ? { enforce_zdr_other: zdrValues.Other }
        : {}),
      // Sent only when the tri-state actually changed (see `byokChanged`), so
      // a null (unset) reading stays unset rather than being overwritten with
      // the toggle's boolean default.
      ...(byokChanged ? { include_byok_in_budgets: includeByok } : {}),
      // Sent only when the selection actually changed (as a set) from the
      // seed — an untouched editor must not rewrite [] into null (lifting a
      // lockdown) or null into anything else on an unrelated rename. When it
      // did change: a non-empty selection travels as-is, and clearing a
      // non-empty seed travels as null ("back to OpenRouter's default"). An
      // empty-for-empty edit (seed [] untouched, or net-zero toggling) omits
      // the field, preserving the lockdown.
      ...(regionsChanged ? { allowed_data_regions: regions.length > 0 ? regions : null } : {}),
    };
    if (existing) {
      update.mutate(
        { id: existing.id, input: body },
        {
          onSuccess: (updated) => {
            void haptics.success();
            announce('Guardrail saved');
            onClose(updated);
          },
        }
      );
    } else {
      create.mutate(
        { ...body, name: trimmedName },
        {
          onSuccess: (created) => {
            void haptics.success();
            announce('Guardrail created');
            onClose(created);
          },
          onError: (err) => {
            // Ambiguous failure (#19): the guardrail may already exist.
            // Announce it, and the gating above now disables Create until
            // the sheet is closed/reopened.
            if (isAmbiguousCreateFailure(err)) {
              announce(
                'This guardrail may already have been created. Close this sheet and check the guardrail list before creating another.'
              );
            }
          },
        }
      );
    }
  }, [
    pending,
    rawNameError,
    rawCapError,
    capMode,
    create,
    existing,
    description,
    byokChanged,
    capText,
    includeByok,
    negativeCapSeed,
    seedCapText,
    seedCapMode,
    seedDescription,
    seedName,
    seedReset,
    name,
    onClose,
    parsedCap,
    regions,
    regionsChanged,
    reset,
    seedZdr,
    unknownReset,
    update,
    zdrTouched,
    zdrValues,
    ambiguousCreateError,
    retryWaiting,
  ]);

  const error = sheetError;
  // Ambiguous-create warning (#19), rendered above the compact ErrorState
  // wherever the form body shows the failure.
  const ambiguousNotice = ambiguousCreateError ? (
    <Notice
      tone="danger"
      alert
      title="This guardrail may already have been created"
      body="The request failed ambiguously, so a live guardrail with this name may already exist even though its response was lost. Close this sheet and check the guardrail list before creating another — creating it again can leave two policies carrying the same name."
    />
  ) : null;
  const byokUnset = existing?.include_byok_in_budgets == null;
  // The unset detail follows the *effective* state (#7): an unset seed
  // toggled on and back off is unset again (submit omits it), so the detail
  // returns with the off switch instead of latching off after the first
  // touch and leaving an explicit-looking Off the write path never sends.
  const showByokUnset = byokUnset && includeByok === seedByok;
  // Seeded regions this app does not know (a future open-enum value such as
  // 'apac'): rendered as their own selected chips so they stay visible and
  // removable instead of silently travelling with every later save. Memoized
  // so the memoized chip row keeps its identity across name keystrokes (#10).
  const unknownSeedRegions = useMemo(
    () =>
      (seedRawRegions ?? []).filter(
        (region) => !REGION_OPTIONS.some((option) => option.value === region)
      ),
    [seedRawRegions]
  );
  // While a negative stored cap stands verbatim in the field, its reset
  // period cannot travel alone (#18): the picker locks and says why, and
  // retyping a valid cap (or choosing No limit) unlocks it.
  const negativeResetLocked = negativeCapSeed && capText === seedCapText;

  return (
    <Sheet
      visible={visible}
      title={existing ? 'Edit guardrail' : 'Create a guardrail'}
      subtitle={
        existing
          ? 'Changes apply to every key and member this guardrail governs'
          : 'Policy is enforced by OpenRouter, not by this app'
      }
      onRequestClose={attemptClose}
      onBackRequest={attemptClose}
      onBlockedBack={() => announce('Please wait — still being sent')}
      returnFocus={returnFocusRef ? { ref: returnFocusRef, label: returnFocusLabel } : undefined}
      dismissible={!pending}
      resetKey={confirmingDiscard ? 'discard' : 'body'}
    >
      {/* The confirmation REPLACES the sheet body (#1): the form (state
          survives in hooks) is unmounted while confirming, so Save cannot
          submit from beneath its own discard prompt and tab order cannot
          run from the prompt into a still-live form. The heading block is
          a real header node so focus can land on it (#24); the buttons
          stay siblings outside it so they remain SR stops. */}
      {confirmingDiscard ? (
        <View style={{ gap: theme.spacing.md }}>
          <View
            ref={confirmHeadingRef}
            accessible
            accessibilityRole="header"
            accessibilityLabel="Discard changes? Your unsaved edits to this guardrail will be lost."
            style={{ gap: theme.spacing.sm }}
          >
            <Text variant="bodyStrong" tone="danger">
              Discard changes?
            </Text>
            <Text variant="caption" tone="secondary">
              Your unsaved edits to this guardrail will be lost.
            </Text>
          </View>
          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Keep editing"
              variant="secondary"
              block
              onPress={() => {
                if (pending) return;
                pendingFocusRef.current = 'name';
                setConfirmingDiscard(false);
              }}
              disabled={pending}
              testID="keep-editing"
            />
            <Button
              label="Discard"
              variant="destructive"
              filledDanger
              block
              onPress={() => {
                if (pending) return;
                onClose();
              }}
              disabled={pending}
              testID="discard-changes"
              accessibilityHint="Closes this form without saving any changes"
            />
          </View>
        </View>
      ) : (
        <>
          <TextField
            inputRef={nameInputRef}
            label="Guardrail name"
            autoCapitalize="words"
            value={name}
            onChangeText={changeName}
            placeholder="e.g. Production"
            error={nameError}
            editable={!pending}
          />

          <TextField
            label="Guardrail description"
            autoCapitalize="sentences"
            hint="What this policy is for. Shown on the list."
            value={description}
            onChangeText={changeDescription}
            placeholder="Optional"
            editable={!pending}
          />

          <Field
            label="Spend cap"
            hint={
              capMode === 'unlimited'
                ? "A guardrail cap is enforced by OpenRouter, not measured by this app. Leave it off to inherit the keys' own caps."
                : 'A guardrail cap is enforced by OpenRouter, not measured by this app.'
            }
          >
            {/* Amount and reset are grouped at the section rhythm (#0), and the
            reset picker carries the same visible overline + caption the key
            cap editors use, so it never reads as a second mode switch. The
            parsed echo rides in the amount field's footer ('= …', tertiary)
            instead of standing between two controls and shoving the reset
            picker down while typing. */}
            <View style={{ gap: theme.spacing.md }}>
              <View style={styles.segments}>
                <Segmented
                  options={CAP_MODES}
                  value={capMode}
                  onChange={changeCapMode}
                  disabled={pending}
                  accessibilityLabel="Spend cap"
                />
              </View>
              {capMode === 'capped' ? (
                <View style={{ gap: theme.spacing.md }}>
                  <TextField
                    accessibilityLabel="Guardrail cap in US dollars"
                    value={capText}
                    onChangeText={changeCapText}
                    placeholder="e.g. 100"
                    keyboardType="decimal-pad"
                    error={capError}
                    editable={unknownReset === null && !pending}
                    footer={
                      parsedCap !== null ? (
                        <Text variant="caption" tone="tertiary">
                          {'= ' + formatMoney(parsedCap)}
                        </Text>
                      ) : undefined
                    }
                    leading={
                      <Text
                        variant="bodyStrong"
                        tone="tertiary"
                        accessibilityElementsHidden
                        importantForAccessibility="no-hide-descendants"
                      >
                        $
                      </Text>
                    }
                  />
                  {unknownReset !== null ? (
                    <Text variant="caption" tone="secondary">
                      Reset period: {unknownReset}. This cadence was set on the account and cannot
                      be changed here — saving other changes leaves the cap and its reset exactly as
                      they are. Choose No limit above to clear the cap deliberately.
                    </Text>
                  ) : (
                    <View style={{ gap: theme.spacing.xs }}>
                      <Text variant="overline" tone="tertiary">
                        Reset period
                      </Text>
                      <View style={styles.segments}>
                        <Segmented
                          options={RESET_OPTIONS}
                          value={reset}
                          onChange={changeReset}
                          disabled={pending || negativeResetLocked}
                          accessibilityLabel="Cap reset period"
                        />
                      </View>
                      <Text variant="caption" tone="tertiary">
                        {negativeResetLocked
                          ? 'The stored cap is invalid, so this reset period cannot travel on its own. Retype a valid cap or choose No limit above to change it.'
                          : guardrailResetCaption(reset)}
                      </Text>
                    </View>
                  )}
                </View>
              ) : null}
            </View>
          </Field>

          <ZdrSection
            values={zdrValues}
            disabled={pending}
            onToggleProvider={toggleZdrProvider}
            onSetAll={setAllZdr}
          />

          <ByokToggleRow
            detail={showByokUnset ? 'Not set — default applies until you turn this on.' : undefined}
            value={includeByok}
            onToggle={toggleByok}
            disabled={pending}
          />

          <RegionChips
            regions={regions}
            unknownSeedRegions={unknownSeedRegions}
            seedRawRegions={seedRawRegions}
            disabled={pending}
            onToggleRegion={toggleRegion}
          />

          <View style={{ gap: theme.spacing.sm }}>
            {existing ? <ReadOnlyLists existing={existing} /> : null}
            <Notice
              tone="info"
              compact
              title="Managed on the web"
              body="Allowed and ignored lists, training flags and content filters are edited in the web editor. This app shows them but does not change them."
            />
            <Button
              label="Open web editor"
              variant="secondary"
              size="sm"
              onPress={() => openExternal(KEYS_URL)}
              leading={<Icon name="external" size={14} />}
              style={{ alignSelf: 'flex-start' }}
              accessibilityHint="Opens OpenRouter key settings in your browser, where these lists are managed"
            />
          </View>

          {ambiguousNotice}

          {error ? <ErrorState error={error} compact /> : null}

          <View style={styles.actionRow}>
            <Button
              label="Cancel"
              variant="ghost"
              onPress={attemptClose}
              disabled={pending}
              style={styles.action}
            />
            <Button
              label={existing ? 'Save changes' : 'Create guardrail'}
              onPress={submit}
              loading={pending}
              disabled={pending || retryWaiting || ambiguousCreateError !== null}
              style={styles.action}
              leading={<Icon name="check" size={16} />}
              accessibilityHint={
                ambiguousCreateError !== null
                  ? 'Close this sheet and check the guardrail list before creating another'
                  : retryWaiting
                    ? 'Wait for the server-requested wait to elapse before trying again'
                    : 'Writes the policy to OpenRouter'
              }
            />
          </View>
        </>
      )}
    </Sheet>
  );
}

/* ------------------------------------------------------ sheet primitives -- */

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <Text variant="overline" tone="tertiary">
        {label}
      </Text>
      {children}
      {error ? (
        <Text variant="caption" tone="danger">
          {error}
        </Text>
      ) : hint ? (
        <Text variant="caption" tone="tertiary">
          {hint}
        </Text>
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------- guardrail card -- */

/**
 * One guardrail card. Memoized, and deliberately hook-free beyond local UI
 * state: it used to create ~9 query/mutation observers per card (detail
 * reads, both rosters, four assignment mutations, delete), so a list of N
 * guardrails mounted ~9N observers before the user touched anything.
 *
 * Now the collapsed card costs zero observers — its count comes from the
 * screen's one bulk grouping and the rosters are the screen's single reads,
 * enabled only while some card is expanded. The detail reads and assignment
 * mutations live in `GuardrailExpandedAssignments`, mounted only while this
 * card is expanded, so each expanded card owns its mutations outright and
 * one card's pending/error can never render on another. Delete is the one
 * exception that stays visible collapsed, so it is a screen-level mutation:
 * while any delete is in flight every card's Delete trigger is disabled
 * (starting a second delete on the shared observer would supersede the
 * first and swallow its callbacks), each card reads only its own pending
 * slice, and failures are retained per guardrail id in screen state. The
 * delete confirmation and the assignment-picker state are likewise screen
 * state, keyed by guardrail id, because the virtualized list unmounts rows
 * scrolled beyond its window — card-local state would reset on remount,
 * dropping an open confirmation or a half-made picker selection.
 */
const GuardrailCard = memo(function GuardrailCard({
  guardrail,
  tier,
  assignmentCounts,
  workspaceName,
  workspacesKnown,
  isDefault,
  expanded,
  online,
  rosterKeys,
  rosterMembers,
  keysRosterOfflinePending,
  membersRosterOfflinePending,
  keysRosterFailed,
  membersRosterFailed,
  confirmingDelete,
  deleteBusy,
  deletePending,
  deleteError,
  keysPickerState,
  membersPickerState,
  onEdit,
  onRegisterEditInvoker,
  onToggleExpanded,
  onRetryKeysRoster,
  onRetryMembersRoster,
  onDelete,
  onRequestDeleteConfirm,
  onCancelDeleteConfirm,
  onPickerStateChange,
}: {
  guardrail: Guardrail;
  tier: CredentialTier | null;
  /**
   * Key/member split this guardrail governs, from the screen's one bulk
   * count. `null` means not known yet (the bulk read has not answered, or
   * failed with nothing cached) — never a guessed zero.
   */
  assignmentCounts: { keyCount: number; memberCount: number } | null;
  /** The workspace this guardrail is scoped to, by name; null = unresolved. */
  workspaceName: string | null;
  /**
   * Whether the workspace roster has loaded (#22). While it is unknown the
   * scope line is a neutral placeholder and the Default chip is suppressed —
   * "not loaded yet" must never read as the verified fact "no such
   * workspace" / "not a default".
   */
  workspacesKnown: boolean;
  /** True only when some workspace names this guardrail its default. */
  isDefault: boolean;
  /** Whether this card's assignments are shown. Owned by the screen. */
  expanded: boolean;
  online: boolean;
  /** The account key roster (the screen's one read); undefined until it lands. */
  rosterKeys: ApiKey[] | undefined;
  /** The organization member roster; undefined until it lands. */
  rosterMembers: OrganizationMember[] | undefined;
  keysRosterOfflinePending: boolean;
  membersRosterOfflinePending: boolean;
  keysRosterFailed: boolean;
  membersRosterFailed: boolean;
  /** Whether this card's delete confirmation is open. Screen-owned (see above). */
  confirmingDelete: boolean;
  /**
   * Whether *any* card's delete is in flight. While true, every card except
   * the pending one's own confirm controls is disabled — a second
   * `mutate()` on the shared observer would detach it from the first delete
   * and swallow that delete's callbacks and error.
   */
  deleteBusy: boolean;
  /** This card's own delete in flight (mutation variables === this id). */
  deletePending: boolean;
  /** This card's retained delete failure, keyed by id in screen state. */
  deleteError: ApiError | null;
  /** Assignment-picker state for the Keys section, screen-owned by key. */
  keysPickerState: AssignmentPickerState;
  /** Assignment-picker state for the Members section, screen-owned by key. */
  membersPickerState: AssignmentPickerState;
  onEdit: (guardrail: Guardrail) => void;
  /**
   * Registers this card's Edit button host node in the screen's
   * per-guardrail invoker map, so the editor Sheet can return focus to it
   * on dismiss (the workspaces budgetRowNodesRef pattern).
   */
  onRegisterEditInvoker: (guardrailId: string, node: View | null) => void;
  onToggleExpanded: (guardrailId: string) => void;
  onRetryKeysRoster: () => void;
  onRetryMembersRoster: () => void;
  onDelete: (guardrailId: string, onDone: () => void) => void;
  onRequestDeleteConfirm: (guardrailId: string) => void;
  onCancelDeleteConfirm: (guardrailId: string) => void;
  onPickerStateChange: (
    pickerKey: string,
    updater: (previous: AssignmentPickerState) => AssignmentPickerState
  ) => void;
}) {
  const theme = useTheme();

  const zdrOn = zdrProviders(guardrail);
  const models = listState(guardrail.allowed_models);
  const providers = listState(guardrail.allowed_providers);
  const regions = listState(guardrail.allowed_data_regions);
  const capLabel = formatCapWithPeriod(guardrail);
  const summary = guardrailSummary(guardrail, assignmentCounts);
  const byokState = triState(guardrail.include_byok_in_budgets);
  // A usable cap is a positive one (#18): zero reads as no cap, and a
  // negative stored value is invalid data, not a functioning containment cap.
  const hasCap = typeof guardrail.limit_usd === 'number' && guardrail.limit_usd > 0;
  const zdrSubtitle =
    zdrOn.length > 0 ? `Enforced for ${zdrOn.map(zdrDisplayName).join(', ')}` : 'Not enforced';
  const zdrValue =
    zdrOn.length === ZDR_PROVIDERS.length
      ? 'All listed'
      : zdrOn.length > 0
        ? `${zdrOn.length} of ${ZDR_PROVIDERS.length}`
        : 'Off';
  const byokSubtitle = byokState === 'unset' ? 'Not set — the account default applies.' : undefined;
  const byokValue = !hasCap
    ? 'No cap set'
    : byokState === 'on'
      ? 'Counted'
      : byokState === 'off'
        ? 'Not counted'
        : 'Not set';
  // While the roster is unknown, default-ness is not a fact yet (#22): the
  // chip and every "default guardrail" claim wait for the loaded roster.
  const showDefault = workspacesKnown && isDefault;

  // The delete confirmation replaces the focused Delete trigger in place;
  // without help a screen reader double-tap lands nowhere and says nothing.
  // Announce the question (Android's only channel) and move focus to the
  // confirmation heading block (iOS `setAccessibilityFocus`).
  const deleteConfirmRef = useRef<View>(null);
  useEffect(() => {
    if (!confirmingDelete) return;
    announce(
      `Delete ${guardrail.name}?${
        showDefault ? ` This is the default guardrail for ${workspaceName ?? 'a workspace'}.` : ''
      }`
    );
    // The ref host is an accessible header node (below): a plain View is
    // not an accessibility element on iOS, so focusing it was a no-op.
    focusAccessibilityNode(deleteConfirmRef.current);
  }, [confirmingDelete, guardrail.name, showDefault, workspaceName]);

  const handleRemove = useCallback(() => {
    onDelete(guardrail.id, () => onCancelDeleteConfirm(guardrail.id));
  }, [guardrail.id, onDelete, onCancelDeleteConfirm]);

  const handleRequestDeleteConfirm = useCallback(() => {
    onRequestDeleteConfirm(guardrail.id);
  }, [guardrail.id, onRequestDeleteConfirm]);

  // While this guardrail's own delete is in flight, Edit and the expand
  // toggle are inert (#15): editing a dying guardrail races its deletion —
  // a save landing after DELETE is silently discarded, one landing before a
  // failed DELETE's retry confuses the sheet — and expanding mounts detail
  // reads for a record that is going away. Scoped to this card only.
  const handleToggleExpanded = useCallback(() => {
    if (deletePending) return;
    onToggleExpanded(guardrail.id);
  }, [deletePending, guardrail.id, onToggleExpanded]);

  const handleEdit = useCallback(() => {
    if (deletePending) return;
    onEdit(guardrail);
  }, [deletePending, guardrail, onEdit]);

  const handleRegisterEditInvoker = useCallback(
    (node: View | null) => onRegisterEditInvoker(guardrail.id, node),
    [guardrail.id, onRegisterEditInvoker]
  );

  return (
    <Surface level="base" style={{ gap: theme.spacing.sm }}>
      <ListRow
        title={guardrail.name}
        subtitle={summary}
        value={capLabel}
        valueTone={
          capLabel === NO_SPEND_CAP_LABEL || capLabel === 'Cap unavailable' ? 'tertiary' : 'primary'
        }
        accessibilityLabel={`${guardrail.name}${guardrail.description ? `, ${guardrail.description}` : ''}, ${summary}${showDefault ? ', default guardrail for a workspace' : ''}`}
        trailing={
          showDefault ? (
            <View style={{ flexDirection: 'row', gap: theme.spacing.xs }}>
              <Chip label="Default" tone="neutral" />
            </View>
          ) : undefined
        }
      />

      {/* The description is its own line (#2): the subtitle always carries the
          summary (cap · ZDR · who it governs) sighted users need collapsed,
          instead of the encouraged description silently demoting it. */}
      {guardrail.description ? (
        <View style={{ paddingHorizontal: theme.spacing.lg }}>
          <Text variant="caption" tone="secondary">
            {guardrail.description}
          </Text>
        </View>
      ) : null}

      <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.xxs }}>
        <Text variant="caption" tone="secondary">
          {workspaceName ??
            (!guardrail.workspace_id
              ? 'Account-wide'
              : workspacesKnown
                ? 'Unknown workspace'
                : 'Workspace not loaded yet')}
        </Text>
        {guardrail.workspace_id ? (
          <Text variant="mono" tone="tertiary">
            {guardrail.workspace_id.slice(0, 8)}
          </Text>
        ) : null}
      </View>

      {/* ----------------------------------------------- assignments -- */}
      <View
        style={{
          paddingHorizontal: theme.spacing.lg,
          flexDirection: 'row',
          flexWrap: 'wrap',
          gap: theme.spacing.sm,
        }}
      >
        <Button
          ref={handleRegisterEditInvoker}
          label="Edit"
          variant="secondary"
          size="sm"
          onPress={handleEdit}
          disabled={deletePending}
          accessibilityLabel={`Edit ${guardrail.name}`}
          accessibilityHint="Opens the editor for this guardrail's policy"
        />
        <Button
          label={expanded ? 'Hide details' : 'Show details'}
          accessibilityLabel={`${expanded ? 'Hide' : 'Show'} details for ${guardrail.name}`}
          variant="secondary"
          size="sm"
          onPress={handleToggleExpanded}
          disabled={deletePending}
          expanded={expanded}
          accessibilityHint={
            expanded
              ? 'Hides the policy details and the keys and members this guardrail applies to'
              : 'Shows the policy details and lists the keys and members this guardrail applies to'
          }
        />
      </View>

      {expanded ? (
        <>
          {/* ------------------------------------------------------ policy -- */}
          <RowGroup>
            <PolicyFactRow
              label="Models"
              state={models}
              list={guardrail.allowed_models}
              ignored={guardrail.ignored_models}
            />
            <PolicyFactRow
              label="Providers"
              state={providers}
              list={guardrail.allowed_providers}
              ignored={guardrail.ignored_providers}
            />
            <PolicyFactRow
              label="Data regions"
              state={regions}
              list={guardrail.allowed_data_regions}
            />
            <ListRow
              title="Zero data retention"
              subtitle={zdrSubtitle}
              value={zdrValue}
              valueTone={zdrOn.length > 0 ? 'accent' : 'secondary'}
              accessibilityLabel={`Zero data retention, ${zdrSubtitle}, ${zdrValue}`}
            />
            <ListRow
              title="BYOK spend in this cap"
              subtitle={byokSubtitle}
              value={byokValue}
              valueTone="secondary"
              accessibilityLabel={
                byokSubtitle
                  ? `BYOK spend in this cap, ${byokSubtitle}, ${byokValue}`
                  : `BYOK spend in this cap, ${byokValue}`
              }
            />
          </RowGroup>

          {/* -------------------------------------------------- filters -- */}
          {guardrail.content_filter_builtins?.length ? (
            <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.xs }}>
              <Text variant="overline" tone="tertiary" accessibilityRole="header">
                Content filters
              </Text>
              <RowGroup>
                {guardrail.content_filter_builtins.map((entry) => {
                  const known = BUILTIN_FILTERS.find((f) => f.slug === entry.slug);
                  const filterLabel = known?.label ?? entry.slug;
                  const action = filterActionLabel(guardrail, entry.slug);
                  const scope = entry.scan_scope ? entry.scan_scope.replace(/_/g, ' ') : undefined;
                  return (
                    <ListRow
                      key={entry.slug}
                      inset
                      title={filterLabel}
                      value={action}
                      valueTone={entry.action === 'block' ? 'danger' : 'secondary'}
                      detail={scope}
                      accessibilityLabel={
                        scope ? `${filterLabel}, ${action}, ${scope}` : `${filterLabel}, ${action}`
                      }
                    />
                  );
                })}
              </RowGroup>
            </View>
          ) : null}

          <GuardrailExpandedAssignments
            guardrailId={guardrail.id}
            guardrailName={guardrail.name}
            isDefault={showDefault}
            workspaceName={workspaceName}
            tier={tier}
            online={online}
            rosterKeys={rosterKeys}
            rosterMembers={rosterMembers}
            keysRosterOfflinePending={keysRosterOfflinePending}
            membersRosterOfflinePending={membersRosterOfflinePending}
            keysRosterFailed={keysRosterFailed}
            membersRosterFailed={membersRosterFailed}
            onRetryKeysRoster={onRetryKeysRoster}
            onRetryMembersRoster={onRetryMembersRoster}
            keysPickerState={keysPickerState}
            membersPickerState={membersPickerState}
            onPickerStateChange={onPickerStateChange}
          />
        </>
      ) : null}

      {/* ---------------------------------------------------- danger -- */}
      <View
        style={{
          paddingHorizontal: theme.spacing.lg,
          paddingBottom: theme.spacing.md,
          gap: theme.spacing.sm,
        }}
      >
        <Text variant="micro" tone="tertiary">
          Created {formatTimestamp(guardrail.created_at)}
        </Text>
        {confirmingDelete ? (
          <View style={{ gap: theme.spacing.sm, marginTop: theme.spacing.sm }}>
            {/* Only the heading/body block is the focusable header node
                (#24): a plain View is not an accessibility element on iOS,
                so focusing it was a no-op. The buttons stay siblings
                outside it so they remain independent SR stops. */}
            <View
              ref={deleteConfirmRef}
              accessible
              accessibilityRole="header"
              accessibilityLabel={`Delete ${guardrail.name}? Every key and member governed by this policy stops being restricted by it immediately. There is no restore, and the restriction does not come back on its own.${showDefault ? ` This is the default guardrail for ${workspaceName ?? 'a workspace'} — deleting it removes the default policy for that workspace.` : ''}`}
              style={{ gap: theme.spacing.sm }}
            >
              <Text variant="bodyStrong" tone="danger">
                Delete {guardrail.name}?
              </Text>
              <Text variant="caption" tone="secondary">
                Every key and member governed by this policy stops being restricted by it
                immediately. There is no restore, and the restriction does not come back on its own.
                {showDefault
                  ? ` This is the default guardrail for ${workspaceName ?? 'a workspace'} — deleting it removes the default policy for that workspace.`
                  : ''}
              </Text>
            </View>
            {deleteError ? <ErrorState error={deleteError} compact /> : null}
            <View style={{ gap: theme.spacing.sm }}>
              <Button
                label="Keep it"
                variant="secondary"
                block
                onPress={() => {
                  if (deletePending) return;
                  onCancelDeleteConfirm(guardrail.id);
                }}
                disabled={deletePending}
              />
              <Button
                label="Delete permanently"
                variant="destructive"
                filledDanger
                block
                onPress={handleRemove}
                loading={deletePending}
                disabled={deleteBusy && !deletePending}
                accessibilityHint="Deletes this guardrail and stops it restricting any key"
              />
            </View>
          </View>
        ) : (
          <Button
            label="Delete guardrail"
            variant="destructive"
            size="sm"
            accessibilityLabel={`Delete ${guardrail.name}`}
            onPress={handleRequestDeleteConfirm}
            disabled={deleteBusy}
            loading={deletePending}
            style={{ alignSelf: 'flex-start' }}
            accessibilityHint="Asks for confirmation before deleting this guardrail"
          />
        )}
      </View>
    </Surface>
  );
});

/**
 * The expanded card's assignments: per-guardrail detail reads plus the
 * assign/unassign mutations.
 *
 * Mounted only while its card is expanded — conditional mounting is what
 * isolates it: collapsed cards create none of these observers, and each
 * expanded card owns its mutation instances outright, so one guardrail's
 * pending/error state can never render on another. The rosters are the
 * screen's single reads passed down; only the detail lists are per-card.
 */
function GuardrailExpandedAssignments({
  guardrailId,
  guardrailName,
  isDefault,
  workspaceName,
  tier,
  online,
  rosterKeys,
  rosterMembers,
  keysRosterOfflinePending,
  membersRosterOfflinePending,
  keysRosterFailed,
  membersRosterFailed,
  onRetryKeysRoster,
  onRetryMembersRoster,
  keysPickerState,
  membersPickerState,
  onPickerStateChange,
}: {
  guardrailId: string;
  guardrailName: string;
  /** Workspace-default guardrails can govern without direct assignments. */
  isDefault: boolean;
  workspaceName: string | null;
  tier: CredentialTier | null;
  online: boolean;
  rosterKeys: ApiKey[] | undefined;
  rosterMembers: OrganizationMember[] | undefined;
  keysRosterOfflinePending: boolean;
  membersRosterOfflinePending: boolean;
  keysRosterFailed: boolean;
  membersRosterFailed: boolean;
  onRetryKeysRoster: () => void;
  onRetryMembersRoster: () => void;
  keysPickerState: AssignmentPickerState;
  membersPickerState: AssignmentPickerState;
  onPickerStateChange: (
    pickerKey: string,
    updater: (previous: AssignmentPickerState) => AssignmentPickerState
  ) => void;
}) {
  const theme = useTheme();
  const assignments = useGuardrailAssignments(tier, guardrailId, true);
  const assignKeys = useAssignKeys(tier);
  const unassignKeys = useUnassignKeys(tier);
  const assignMembers = useAssignMembers(tier);
  const unassignMembers = useUnassignMembers(tier);

  const membersList = useMemo(() => rosterMembers ?? [], [rosterMembers]);
  const keysList = useMemo(() => rosterKeys ?? [], [rosterKeys]);
  const keysOfflinePending =
    keysRosterOfflinePending ||
    isOfflinePending(assignments.keys.isPending, assignments.keys.fetchStatus, online);
  const membersOfflinePending =
    membersRosterOfflinePending ||
    isOfflinePending(assignments.members.isPending, assignments.members.fetchStatus, online);

  const assignedKeysData = assignments.keys.data?.data;
  const assignedMembersData = assignments.members.data?.data;
  const assignedKeys = useMemo(() => assignedKeysData ?? [], [assignedKeysData]);
  const assignedMembers = useMemo(() => assignedMembersData ?? [], [assignedMembersData]);
  // Server totals for the section chips. `null` (unreported, or the side has
  // not answered) never becomes a stated count; the chip falls back to the
  // read's own state instead.
  const keysTotalCount = assignments.keys.data?.totalCount ?? null;
  const membersTotalCount = assignments.members.data?.totalCount ?? null;

  /**
   * Assignment rows carry a `user_id` and nothing else, so the list used to
   * render an opaque id — directly above a picker that lists the same people by
   * name, from a roster this card already holds. The roster is the only thing
   * that can join the two, and an id the reader cannot match to a person makes
   * "who does this policy govern?" unanswerable on the screen that asks it. A
   * member the roster has not named yet reads as "Unknown member" (#6) — the
   * raw id never stands as a title; its fragment rides in the row detail.
   */
  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of membersList) {
      if (member.id) map.set(member.id, memberName(member));
    }
    return map;
  }, [membersList]);

  /**
   * The same join for keys, by hash. It is also what keeps an optimistic
   * assignment row readable: the optimistic row seeds `key_name: null`, so
   * without the roster it flashed the raw hash that the picker had just
   * shown by name. The server row's own fields still win when present.
   */
  const keyNameByHash = useMemo(() => {
    const map = new Map<string, string>();
    for (const key of keysList) {
      if (key.hash) map.set(key.hash, key.name?.trim() || key.label || key.hash);
    }
    return map;
  }, [keysList]);

  // Short stable fragments disambiguate same-named keys/members in the
  // picker (human name first, fragment as the detail). Short test-fixture
  // ids stay whole-name only — a fragment is for long opaque ids.
  const fragmentOf = (id: string): string | undefined =>
    id.length > 8 ? id.slice(0, 8) : undefined;

  const assignedKeyIds = useMemo(
    () => new Set(assignedKeys.map((row) => row.key_hash)),
    [assignedKeys]
  );
  const assignedMemberIds = useMemo(
    () => new Set(assignedMembers.map((row) => row.user_id)),
    [assignedMembers]
  );

  const keyCandidates = useMemo(
    () =>
      keysList.flatMap((key) => {
        if (!key.hash || assignedKeyIds.has(key.hash)) return [];
        const label = key.name?.trim() || key.label || key.hash || 'Unnamed key';
        return [
          {
            id: key.hash,
            label,
            detail: fragmentOf(key.hash),
            // Pre-lowercased once at build (#9): the picker filter used to
            // lowercase every candidate's search text on every keystroke.
            searchText: `${label} ${key.hash}`.toLowerCase(),
          },
        ];
      }),
    [assignedKeyIds, keysList]
  );

  const memberCandidates = useMemo(
    () =>
      membersList.flatMap((member) => {
        if (!member.id || assignedMemberIds.has(member.id)) return [];
        const label = memberName(member);
        return [
          {
            id: member.id,
            label,
            detail: fragmentOf(member.id),
            searchText: `${label} ${member.id}`.toLowerCase(),
          },
        ];
      }),
    [assignedMemberIds, membersList]
  );

  const assignedKeyRows = useMemo(
    () =>
      assignedKeys.map((row) => ({
        id: row.key_hash,
        label:
          row.key_name?.trim() || row.key_label || keyNameByHash.get(row.key_hash) || row.key_hash,
        detail:
          [row.key_label ?? undefined, fragmentOf(row.key_hash)].filter(Boolean).join(' · ') ||
          undefined,
      })),
    [assignedKeys, keyNameByHash]
  );

  const assignedMemberRows = useMemo(
    () =>
      assignedMembers.map((row: MemberAssignment) => {
        const assignedByName = row.assigned_by ? memberNameById.get(row.assigned_by) : undefined;
        return {
          id: row.user_id,
          // Never the raw user id as the title (#6): until the roster lands
          // (or for a member it did not return) the row reads "Unknown
          // member", with the id fragment carried in the detail below.
          label: memberNameById.get(row.user_id) ?? 'Unknown member',
          // Resolve `assigned_by` through the roster; a raw user id the
          // roster cannot name is dropped rather than shown.
          detail:
            [assignedByName ? `assigned by ${assignedByName}` : undefined, fragmentOf(row.user_id)]
              .filter(Boolean)
              .join(' · ') || undefined,
        };
      }),
    [assignedMembers, memberNameById]
  );

  // Stable mutation callbacks (destructured `mutate` identities). No
  // per-call counts invalidation: the assignment hooks already invalidate
  // the bulk counts on settle — repeating it here bought a second full
  // bulk walk per toggle for the same fact.
  //
  // Each wrapper also resets BOTH observers of its kind before mutating
  // (#16): the section renders the first non-null error of the pair, so a
  // failed assign's error would otherwise outlive a later successful
  // unassign — and hide that unassign's own later failure behind it. The
  // displayed error is then always the most recent operation's.
  //
  // The server's own changed-row count is threaded to the caller's
  // onSuccess (#16): the announcement reports what the server actually
  // assigned, not how many rows the picker had selected (an already-governed
  // candidate changes nothing server-side). A non-number result (a drifted
  // response shape) passes `undefined` and the caller falls back to its
  // pick count.
  const assignKeysMutate = assignKeys.mutate;
  const unassignKeysMutate = unassignKeys.mutate;
  const assignMembersMutate = assignMembers.mutate;
  const unassignMembersMutate = unassignMembers.mutate;
  const assignKeysReset = assignKeys.reset;
  const unassignKeysReset = unassignKeys.reset;
  const assignMembersReset = assignMembers.reset;
  const unassignMembersReset = unassignMembers.reset;
  const handleAssignKeys = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) => {
      assignKeysReset();
      unassignKeysReset();
      assignKeysMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: () => callbacks?.onError?.(),
        }
      );
    },
    [assignKeysMutate, assignKeysReset, unassignKeysReset, guardrailId]
  );
  const handleRemoveKeys = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) => {
      assignKeysReset();
      unassignKeysReset();
      unassignKeysMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: () => callbacks?.onError?.(),
        }
      );
    },
    [assignKeysReset, guardrailId, unassignKeysMutate, unassignKeysReset]
  );
  const handleAssignMembers = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) => {
      assignMembersReset();
      unassignMembersReset();
      assignMembersMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: () => callbacks?.onError?.(),
        }
      );
    },
    [assignMembersMutate, assignMembersReset, unassignMembersReset, guardrailId]
  );
  const handleRemoveMembers = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) => {
      assignMembersReset();
      unassignMembersReset();
      unassignMembersMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: () => callbacks?.onError?.(),
        }
      );
    },
    [assignMembersReset, guardrailId, unassignMembersMutate, unassignMembersReset]
  );

  // Stable retry/load-failed props for the memoized sections (#9): fresh
  // objects and arrows per render defeated the section memo, re-rendering
  // both sections (and every row) on each picker keystroke.
  const refetchKeysAssignments = assignments.keys.refetch;
  const refetchMembersAssignments = assignments.members.refetch;
  const keysAssignmentsIsError = assignments.keys.isError;
  const membersAssignmentsIsError = assignments.members.isError;
  const retryKeysList = useCallback(() => {
    // Only what actually failed: refetching a list that answered would
    // spend a request to learn nothing.
    if (keysAssignmentsIsError) void refetchKeysAssignments();
    if (keysRosterFailed) onRetryKeysRoster();
  }, [keysAssignmentsIsError, refetchKeysAssignments, keysRosterFailed, onRetryKeysRoster]);
  const retryMembersList = useCallback(() => {
    if (membersAssignmentsIsError) void refetchMembersAssignments();
    if (membersRosterFailed) onRetryMembersRoster();
  }, [
    membersAssignmentsIsError,
    refetchMembersAssignments,
    membersRosterFailed,
    onRetryMembersRoster,
  ]);
  const keysLoadFailed = useMemo(
    () =>
      keysAssignmentsIsError || (keysPickerState.picking && keysRosterFailed)
        ? { noun: 'key list', onRetry: retryKeysList }
        : null,
    [keysAssignmentsIsError, keysPickerState.picking, keysRosterFailed, retryKeysList]
  );
  const membersLoadFailed = useMemo(
    () =>
      membersAssignmentsIsError || (membersPickerState.picking && membersRosterFailed)
        ? { noun: 'member list', onRetry: retryMembersList }
        : null,
    [membersAssignmentsIsError, membersPickerState.picking, membersRosterFailed, retryMembersList]
  );
  const offlineRetryKeys = useCallback(() => {
    void refetchKeysAssignments();
    onRetryKeysRoster();
  }, [refetchKeysAssignments, onRetryKeysRoster]);
  const offlineRetryMembers = useCallback(() => {
    void refetchMembersAssignments();
    onRetryMembersRoster();
  }, [refetchMembersAssignments, onRetryMembersRoster]);
  // A roster that failed (or is paused offline) is not "still loading"
  // (#20): the picker caption names the unavailability instead of claiming
  // progress that will never resolve on its own.
  const keysCandidatesUnavailable: 'failed' | 'offline' | null =
    rosterKeys === undefined && keysRosterFailed
      ? 'failed'
      : rosterKeys === undefined && keysRosterOfflinePending
        ? 'offline'
        : null;
  const membersCandidatesUnavailable: 'failed' | 'offline' | null =
    rosterMembers === undefined && membersRosterFailed
      ? 'failed'
      : rosterMembers === undefined && membersRosterOfflinePending
        ? 'offline'
        : null;

  return (
    <View style={{ gap: theme.spacing.md }}>
      <AssignmentSection
        title="Keys"
        pickerKey={`${guardrailId}:keys`}
        pickerState={keysPickerState}
        onPickerStateChange={onPickerStateChange}
        guardrailName={guardrailName}
        isDefault={isDefault}
        defaultWorkspaceName={workspaceName}
        candidatesPending={rosterKeys === undefined && keysCandidatesUnavailable === null}
        candidatesUnavailable={keysCandidatesUnavailable}
        totalCount={keysTotalCount}
        pending={assignKeys.isPending || unassignKeys.isPending}
        error={(assignKeys.error ?? unassignKeys.error) as ApiError | null}
        isLoading={assignments.keys.isPending && !keysOfflinePending}
        offlinePending={keysOfflinePending}
        onOfflineRetry={offlineRetryKeys}
        loadFailed={keysLoadFailed}
        onAdd={handleAssignKeys}
        onRemove={handleRemoveKeys}
        candidates={keyCandidates}
        assigned={assignedKeyRows}
      />

      <AssignmentSection
        title="Members"
        pickerKey={`${guardrailId}:members`}
        pickerState={membersPickerState}
        onPickerStateChange={onPickerStateChange}
        guardrailName={guardrailName}
        isDefault={isDefault}
        defaultWorkspaceName={workspaceName}
        candidatesPending={rosterMembers === undefined && membersCandidatesUnavailable === null}
        candidatesUnavailable={membersCandidatesUnavailable}
        totalCount={membersTotalCount}
        pending={assignMembers.isPending || unassignMembers.isPending}
        error={(assignMembers.error ?? unassignMembers.error) as ApiError | null}
        isLoading={assignments.members.isPending && !membersOfflinePending}
        offlinePending={membersOfflinePending}
        onOfflineRetry={offlineRetryMembers}
        loadFailed={membersLoadFailed}
        addControl={
          rosterMembers === undefined ? undefined : membersList.length === 0 ? 'none' : undefined
        }
        onAdd={handleAssignMembers}
        onRemove={handleRemoveMembers}
        // The assignment routes key on `user_id`, and
        // `OrganizationMember.id` *is* that user id — the spec calls it
        // "User ID of the organization member" — so this roster is a
        // complete source of assignable ids. That is the join
        // `POST /workspaces/{id}/members/add` cannot make, because it
        // needs a `user_id` the roster does not expose under that name.
        candidates={memberCandidates}
        assigned={assignedMemberRows}
      />
    </View>
  );
}

/**
 * One allow/deny fact row.
 *
 * The value carries the *count state* only when there is one to carry: an
 * inherited ('Default') list renders no chip at all — the sentence under the
 * title is the fact, and a shop-wide row of identical Default chips taught
 * readers to skip the line entirely. `ignored_*` is folded into the same
 * subtitle: a deny-list and an allow-list are opposites, and showing only
 * the allow-list would hide the exclusions.
 */
function PolicyFactRow({
  label,
  state,
  list,
  ignored,
}: {
  label: string;
  state: { label: string; tone: 'neutral' | 'accent' | 'danger'; body: string; short: string };
  list: readonly string[] | null | undefined;
  ignored?: readonly string[] | null;
}) {
  const hasList = Boolean(list && state.label !== 'Default' && state.label !== 'None');
  // Full enumeration for assistive technology, capped preview for sighted
  // layout (#12): an allow-list can carry hundreds of ids, and mounting it
  // as one multi-kilobyte paragraph per card is layout the $150 phone pays
  // on every render for information the count chip already states. The row
  // is one grouped stop (#21), so screen-reader users hear the full list.
  const fullBase = hasList && list ? list.join(', ') : state.short;
  const visibleBase = hasList && list ? listPreview(list) : state.short;
  const hasIgnored = Boolean(ignored && ignored.length > 0);
  const fullSubtitle =
    hasIgnored && ignored
      ? state.label === 'Default'
        ? `OpenRouter default, with exclusions: ${ignored.join(', ')}`
        : `${fullBase} Excluded: ${ignored.join(', ')}`
      : fullBase;
  const subtitle =
    hasIgnored && ignored
      ? state.label === 'Default'
        ? `OpenRouter default, with exclusions: ${listPreview(ignored)}`
        : `${visibleBase} Excluded: ${listPreview(ignored)}`
      : visibleBase;
  const value = state.label === 'Default' ? undefined : state.label;
  return (
    <ListRow
      title={label}
      subtitle={subtitle}
      accessibilityLabel={[label, fullSubtitle, value].filter(Boolean).join(', ')}
      value={value}
      valueTone={
        state.label === 'Default'
          ? 'secondary'
          : state.tone === 'accent'
            ? 'accent'
            : state.tone === 'danger'
              ? 'danger'
              : 'secondary'
      }
    />
  );
}

/** How many picker rows render before the user asks for more. */
const PICKER_PAGE_SIZE = 20;

/**
 * One assignment picker's ephemeral UI state. Screen-owned, keyed
 * `${guardrailId}:keys` / `${guardrailId}:members`: the virtualized list
 * unmounts a card scrolled beyond its window (and collapsing a card
 * unmounts this section outright), so state held here — in
 * `GuardrailExpandedAssignments` or its sections — reset on remount and a
 * half-made pick (selections, typed search) vanished. The screen holds it
 * beside `expandedIds`, where it survives both.
 */
interface AssignmentPickerState {
  picking: boolean;
  selected: string[];
  confirmingId: string | null;
  search: string;
  visibleCount: number;
}

/**
 * The untouched picker. One shared frozen-shape instance: a card whose
 * picker was never opened receives this exact object on every render, so
 * its identity never breaks the memoized card's shallow compare.
 */
const DEFAULT_PICKER_STATE: AssignmentPickerState = {
  picking: false,
  selected: [],
  confirmingId: null,
  search: '',
  visibleCount: PICKER_PAGE_SIZE,
};

/**
 * One picker candidate row (#9). Primitive props plus the section's stable
 * toggle callback: a search keystroke re-renders only the rows whose
 * selected flag actually flips, instead of every candidate in both sections.
 * While a mutation is in flight the row is disabled (#19) — interim toggles
 * would be silently discarded by the success-path clear.
 */
/** The keyboard-event shape RNW hands a web `onKeyDown` (the BYOK pattern). */
type WebKeyDownEvent = { key: string; preventDefault?: () => void; repeat?: boolean };

const CandidateRow = memo(function CandidateRow({
  id,
  label,
  detail,
  selected,
  disabled,
  tabbable,
  rowIndex,
  onRegisterNode,
  onKeyDownAt,
  onToggle,
}: {
  id: string;
  label: string;
  detail?: string;
  selected: boolean;
  disabled: boolean;
  /** Web roving tab stop (#21): exactly one candidate row is tabbable. */
  tabbable: boolean;
  /** Position in the visible candidate slice, for the roving handler. */
  rowIndex: number;
  onRegisterNode: (index: number, node: View | null) => void;
  onKeyDownAt: (index: number, event: WebKeyDownEvent) => void;
  onToggle: (id: string) => void;
}) {
  const theme = useTheme();
  const handlePress = useCallback(() => onToggle(id), [id, onToggle]);
  const handleRef = useCallback(
    (node: View | null) => onRegisterNode(rowIndex, node),
    [rowIndex, onRegisterNode]
  );
  const handleKeyDown = useCallback(
    (event: WebKeyDownEvent) => onKeyDownAt(rowIndex, event),
    [rowIndex, onKeyDownAt]
  );
  return (
    <Pressable
      ref={handleRef}
      onPress={handlePress}
      disabled={disabled}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected, disabled }}
      accessibilityLabel={detail ? `${label}, ${detail}` : label}
      {...(Platform.OS === 'web'
        ? ({
            // RNW drops `accessibilityState` from the DOM: without
            // aria-checked a web SR hears no selected state (#21), and
            // Space scrolls instead of toggling (Enter/click only for
            // button roles), so both are wired by hand. Arrows/Home/End
            // move focus via the parent's roving handler.
            tabIndex: tabbable ? 0 : -1,
            'aria-checked': selected,
            onKeyDown: handleKeyDown,
          } as Record<string, unknown>)
        : null)}
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        selected ? { backgroundColor: theme.colors.selectedSubtle } : null,
        pressed || (hovered && !selected) ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
      <ListRow
        inset
        title={label}
        subtitle={detail}
        trailing={
          <Icon
            name={selected ? 'check' : 'add'}
            size={16}
            tone={selected ? 'accent' : 'secondary'}
          />
        }
      />
    </Pressable>
  );
});

/**
 * One assigned row with its remove confirmation (#9). Same memo contract as
 * `CandidateRow`: the confirm state arrives as a boolean primitive, and the
 * three callbacks are stable for the section's lifetime.
 */
const AssignedRow = memo(function AssignedRow({
  id,
  label,
  detail,
  confirming,
  disabled,
  guardrailName,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  id: string;
  label: string;
  detail?: string;
  confirming: boolean;
  disabled: boolean;
  guardrailName: string;
  onRequestRemove: (id: string) => void;
  onCancelRemove: () => void;
  onConfirmRemove: (id: string, label: string) => void;
}) {
  const theme = useTheme();
  const handleRequest = useCallback(() => onRequestRemove(id), [id, onRequestRemove]);
  const handleConfirm = useCallback(() => onConfirmRemove(id, label), [id, label, onConfirmRemove]);
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <ListRow
        inset
        title={label}
        subtitle={detail}
        trailing={
          confirming ? undefined : (
            <Button
              label="Remove"
              accessibilityLabel={`Remove ${label}`}
              variant="ghost"
              size="sm"
              onPress={handleRequest}
              disabled={disabled}
              testID={`unassign-${id}`}
              accessibilityHint={`Stops ${label} being governed by this guardrail`}
            />
          )
        }
      />
      {confirming ? (
        <View style={{ gap: theme.spacing.sm }}>
          <Text variant="bodyStrong">Stop governing {label}?</Text>
          <Text variant="caption" tone="secondary">
            It will no longer be restricted by {guardrailName}.
          </Text>
          <View style={styles.actionRow}>
            <Button
              label="Keep"
              variant="secondary"
              onPress={onCancelRemove}
              style={styles.action}
              testID={`keep-${id}`}
            />
            <Button
              label="Remove"
              accessibilityLabel={`Remove ${label}`}
              variant="destructive"
              onPress={handleConfirm}
              disabled={disabled}
              style={styles.action}
              testID={`confirm-unassign-${id}`}
              accessibilityHint={`Stops ${label} being governed by ${guardrailName}`}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
});

/**
 * Assign / unassign for one subject type.
 *
 * A guardrail with nothing assigned is inert, so this is offered inline rather
 * than hidden behind a separate screen: the count and the list that produces
 * it have to be visible together.
 *
 * Memoized (#9): the parent passes stable callbacks and memoized
 * load-failed/retry props, so typing in the *other* section's picker — or in
 * this one's search box, which changes only this section's picker state —
 * does not re-render this section's rows.
 */
const AssignmentSection = memo(function AssignmentSection({
  title,
  pickerKey,
  pickerState,
  onPickerStateChange,
  guardrailName,
  isDefault,
  defaultWorkspaceName,
  candidatesPending,
  candidatesUnavailable,
  totalCount,
  assigned,
  candidates,
  addControl,
  isLoading,
  pending,
  error,
  loadFailed,
  offlinePending,
  onOfflineRetry,
  onAdd,
  onRemove,
}: {
  title: string;
  /** Screen-state key for this picker's state (`${guardrailId}:keys|members`). */
  pickerKey: string;
  /** This picker's screen-owned state (see `AssignmentPickerState`). */
  pickerState: AssignmentPickerState;
  onPickerStateChange: (
    pickerKey: string,
    updater: (previous: AssignmentPickerState) => AssignmentPickerState
  ) => void;
  guardrailName: string;
  /** Workspace-default guardrails can govern subjects with no direct rows. */
  isDefault?: boolean;
  /** Name of the workspace this guardrail defaults for, when known. */
  defaultWorkspaceName?: string | null;
  /**
   * The roster behind `candidates` has not landed yet. The Assign opener
   * still shows (tapping it is what loads the roster); the picker says
   * "Loading…" instead of claiming nothing matches.
   */
  candidatesPending?: boolean;
  /**
   * The roster behind `candidates` never landed (failed, or paused offline)
   * rather than still loading (#20): the picker caption says so instead of
   * showing "Loading…" forever.
   */
  candidatesUnavailable?: 'failed' | 'offline' | null;
  /**
   * The server's total for this side, from the detail read — not the number
   * of rows on the fetched page. `null` means the server did not report one.
   */
  totalCount: number | null;
  assigned: { id: string; label: string; detail?: string }[];
  candidates: { id: string; label: string; detail?: string; searchText?: string }[];
  /**
   * Set to `'none'` when the candidate list is empty *because the roster is
   * empty*, so the section can say so. Left undefined, an empty candidate
   * list means "everything assignable is already assigned" and hides the add
   * control — a different fact that would otherwise be indistinguishable.
   */
  addControl?: 'none';
  isLoading: boolean;
  pending: boolean;
  error: ApiError | null;
  /**
   * §6.9's partial state for this section: at least one of the two reads behind
   * it — the assignments list, or the roster the picker draws from — failed
   * while the rest of the card loaded.
   *
   * It is a *notice*, not an `ErrorState`, because there is still a whole
   * rendered list of policies around it. And it exists because the failure was
   * otherwise indistinguishable from an empty policy: `assigned` falls back to
   * `[]` and the candidate list to nothing, so the section announced an empty
   * verdict about data it had never read. "We could not read it" and "there
   * is none" are opposite claims
   * and only one of them is true here. Cached data kept after a failed
   * refetch still counts as known — the chip shows its total and this notice
   * carries the retry.
   */
  loadFailed?: { noun: string; onRetry: () => void } | null;
  /** Paused-offline pending reads: chip/notice say so instead of "Reading…". */
  offlinePending?: boolean;
  onOfflineRetry?: () => void;
  onAdd: (
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onRemove: (
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
}) {
  const theme = useTheme();
  const { picking, selected, confirmingId, search, visibleCount } = pickerState;
  const setPickerState = useCallback(
    (updater: (previous: AssignmentPickerState) => AssignmentPickerState) => {
      onPickerStateChange(pickerKey, updater);
    },
    [onPickerStateChange, pickerKey]
  );

  const assignSelected = useCallback(() => {
    if (selected.length === 0 || pending) return;
    // Close and clear only on success. A failed assign keeps the picker open
    // with the selection intact and the error rendered inside it — discarding
    // the picks before the request settled lost the user's work on exactly
    // the accounts (slow, flaky) where re-picking hurts most.
    const pickedCount = selected.length;
    const noun = title === 'Keys' ? 'key' : 'member';
    onAdd(selected, {
      onSuccess: (serverCount) => {
        // Report the server's delta, not the pick count (#16): assigning an
        // already-governed candidate changes nothing server-side, and the
        // announcement must not claim otherwise.
        const assignedCount = serverCount ?? pickedCount;
        if (assignedCount === 0) {
          announce(`Already assigned to ${guardrailName} — no new ${noun} was added`);
        } else {
          announce(
            `Assigned ${assignedCount} ${noun}${assignedCount === 1 ? '' : 's'} to ${guardrailName}`
          );
        }
        setPickerState((previous) => ({
          ...previous,
          selected: [],
          search: '',
          visibleCount: PICKER_PAGE_SIZE,
          picking: false,
        }));
      },
    });
  }, [onAdd, pending, selected, setPickerState, guardrailName, title]);

  // The picker locks while a mutation is in flight (#19): interim edits used
  // to be silently discarded by the success-path clear above.
  const closePicker = useCallback(() => {
    if (pending) return;
    setPickerState((previous) => ({
      ...previous,
      picking: false,
      selected: [],
      search: '',
      visibleCount: PICKER_PAGE_SIZE,
    }));
  }, [pending, setPickerState]);

  const changeSearch = useCallback(
    (text: string) => {
      if (pending) return;
      setPickerState((previous) => ({ ...previous, search: text, visibleCount: PICKER_PAGE_SIZE }));
    },
    [pending, setPickerState]
  );

  const toggleCandidate = useCallback(
    (id: string) => {
      if (pending) return;
      setPickerState((previous) => ({
        ...previous,
        selected: previous.selected.includes(id)
          ? previous.selected.filter((x) => x !== id)
          : [...previous.selected, id],
      }));
    },
    [pending, setPickerState]
  );

  const requestRemove = useCallback(
    (id: string) => {
      if (pending) return;
      setPickerState((previous) => ({ ...previous, confirmingId: id }));
    },
    [pending, setPickerState]
  );

  const cancelRemove = useCallback(() => {
    setPickerState((previous) => ({ ...previous, confirmingId: null }));
  }, [setPickerState]);

  const confirmRemove = useCallback(
    (id: string, label: string) => {
      if (pending) return;
      setPickerState((previous) => ({ ...previous, confirmingId: null }));
      onRemove([id], {
        onSuccess: (serverCount) => {
          if (serverCount === 0) {
            announce(`${label} was not removed — already unassigned from ${guardrailName}`);
          } else {
            announce(`Removed ${label} from ${guardrailName}`);
          }
        },
      });
    },
    [onRemove, pending, setPickerState, guardrailName]
  );

  const query = search.trim().toLowerCase();
  const filteredCandidates = useMemo(
    () =>
      query.length === 0
        ? candidates
        : candidates.filter((item) =>
            (item.searchText ?? item.label.toLowerCase()).includes(query)
          ),
    [candidates, query]
  );
  const visibleCandidates = filteredCandidates.slice(0, visibleCount);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  // Candidate-row roving tabindex (#21, the BYOK workspace-radiogroup
  // pattern): one tab stop (the first selected row, else the first row),
  // Space toggles, arrows/Home/End move focus with wrap. RNW drops
  // `accessibilityState` from the DOM and only activates Space on
  // role=button, so the web behaviour is wired by hand on each row. The
  // visible slice rides a ref so the handler identity stays stable and
  // the memoized rows keep their bail-out.
  const candidateRowRefs = useRef<(View | null)[]>([]);
  const visibleCandidatesRef = useRef(visibleCandidates);
  useEffect(() => {
    visibleCandidatesRef.current = visibleCandidates;
  }, [visibleCandidates]);
  const registerCandidateNode = useCallback((index: number, node: View | null) => {
    candidateRowRefs.current[index] = node;
  }, []);
  const onCandidateKeyDownAt = useCallback(
    (index: number, event: WebKeyDownEvent) => {
      if (event.repeat || pending) return;
      const rows = visibleCandidatesRef.current;
      if (rows.length === 0) return;
      const move = (target: number) => {
        event.preventDefault?.();
        const next = ((target % rows.length) + rows.length) % rows.length;
        focusAccessibilityNode(candidateRowRefs.current[next]);
      };
      if (event.key === ' ') {
        event.preventDefault?.();
        const item = rows[index];
        if (item) toggleCandidate(item.id);
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        move(index + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        move(index - 1);
      } else if (event.key === 'Home') {
        move(0);
      } else if (event.key === 'End') {
        move(rows.length - 1);
      }
    },
    [pending, toggleCandidate]
  );
  const candidateTabStopIndex = Math.max(
    0,
    visibleCandidates.findIndex((item) => selectedSet.has(item.id))
  );

  // Assigned rows render behind the same page cap as picker candidates: a
  // guardrail governing ~100 subjects must not mount ~200 rows (each Remove
  // Button allocates animation state) inside one FlatList cell on expand.
  const [assignedWindow, setAssignedWindow] = useState<{ resetKey: string; count: number }>({
    resetKey: '',
    count: PICKER_PAGE_SIZE,
  });
  // Keyed on the picker alone (#14): embedding the server total snapped the
  // window back to 20 on every assign/unassign (the optimistic append shifts
  // the total), hiding the just-appended row behind "Show more" after a
  // successful assign. `slice` already handles shrinkage; the user's
  // Show-more count persists across local changes.
  const assignedResetKey = pickerKey;
  const visibleAssignedCount =
    assignedWindow.resetKey === assignedResetKey ? assignedWindow.count : PICKER_PAGE_SIZE;
  const visibleAssigned = assigned.slice(0, visibleAssignedCount);

  // Picker search counts announced debounced (the BYOK provider-search
  // pattern), re-armed when the search clears.
  const searchCountLine =
    picking && search.trim() !== ''
      ? `${filteredCandidates.length} of ${candidates.length} ${filteredCandidates.length === 1 ? 'matches' : 'match'}`
      : null;
  const lastAnnouncedSearchCount = useRef<string | null>(null);
  useEffect(() => {
    if (searchCountLine === null) {
      lastAnnouncedSearchCount.current = null;
      return;
    }
    if (lastAnnouncedSearchCount.current === searchCountLine) return;
    const timer = setTimeout(() => {
      lastAnnouncedSearchCount.current = searchCountLine;
      announce(searchCountLine);
    }, SEARCH_ANNOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchCountLine]);

  // Inline transitions replace the focused control; announce them so a
  // screen-reader user is not left on a vanished stop.
  useEffect(() => {
    if (picking) announce(`Assign ${title.toLowerCase()} to ${guardrailName}`);
  }, [picking, title, guardrailName]);
  useEffect(() => {
    if (!confirmingId) return;
    const target = assigned.find((item) => item.id === confirmingId);
    if (target) announce(`Stop governing ${target.label}?`);
  }, [confirmingId, assigned]);

  /**
   * The count chip is a claim about what this guardrail governs, and "0
   * assigned" is the strongest claim on the screen: it says the policy is
   * inert. Before the assignment read answers, and if it fails with nothing
   * cached, the list behind this number is empty for a reason that is *not*
   * "there is none" — so the chip reads as the read's state and leaves the
   * count to the notice and the rows below. When the server reported a
   * total, the chip shows that total, never the page length.
   */
  const countChip = offlinePending
    ? { label: 'Offline — not read', tone: 'warning' as const }
    : totalCount !== null
      ? {
          label: `${totalCount} assigned`,
          tone: totalCount > 0 ? ('accent' as const) : ('warning' as const),
        }
      : isLoading
        ? { label: 'Reading…', tone: 'neutral' as const }
        : loadFailed
          ? { label: 'Not read', tone: 'warning' as const }
          : {
              label: `${assigned.length} assigned`,
              tone: assigned.length > 0 ? ('accent' as const) : ('warning' as const),
            };

  const shortfall =
    totalCount !== null && assigned.length < totalCount ? totalCount - assigned.length : 0;

  return (
    <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.sm }}>
      <View style={styles.flagRow}>
        <Text
          variant="overline"
          tone="tertiary"
          style={styles.flagLabel}
          accessibilityRole="header"
        >
          {title}
        </Text>
        <Chip label={countChip.label} tone={countChip.tone} />
      </View>

      {loadFailed ? (
        <PartialNotice failedCount={1} noun={loadFailed.noun} onRetry={loadFailed.onRetry} />
      ) : offlinePending ? (
        <PartialNotice
          failedCount={1}
          noun={title === 'Keys' ? 'key list' : 'member list'}
          onRetry={() => onOfflineRetry?.()}
        />
      ) : null}

      {shortfall > 0 ? (
        <Text variant="caption" tone="tertiary">
          Showing {assigned.length} of {totalCount} assigned — the rest are on later pages.
        </Text>
      ) : null}

      {assigned.length === 0 && !loadFailed && !offlinePending && !isLoading ? (
        <Text variant="caption" tone="warning">
          {isDefault
            ? `Nothing assigned directly. As ${
                defaultWorkspaceName
                  ? `the default guardrail for ${defaultWorkspaceName}`
                  : 'a workspace default guardrail'
              }, this policy can still apply to that workspace.`
            : 'Nothing assigned here.'}
        </Text>
      ) : null}

      {isLoading && !offlinePending ? (
        <SkeletonList rows={2} accessibilityLabel={`Loading assigned ${title.toLowerCase()}`} />
      ) : null}

      {visibleAssigned.map((item) => (
        <AssignedRow
          key={item.id}
          id={item.id}
          label={item.label}
          detail={item.detail}
          confirming={confirmingId === item.id}
          disabled={pending}
          guardrailName={guardrailName}
          onRequestRemove={requestRemove}
          onCancelRemove={cancelRemove}
          onConfirmRemove={confirmRemove}
        />
      ))}

      {assigned.length > visibleAssignedCount ? (
        <Button
          label={`Show more assigned ${title.toLowerCase()} (${assigned.length - visibleAssignedCount} more)`}
          variant="ghost"
          size="sm"
          onPress={() =>
            setAssignedWindow({
              resetKey: assignedResetKey,
              count: visibleAssignedCount + PICKER_PAGE_SIZE,
            })
          }
          disabled={pending}
          style={{ alignSelf: 'flex-start' }}
          accessibilityHint={`Shows more assigned ${title.toLowerCase()} in this section`}
        />
      ) : null}

      {candidates.length > 0 || picking || candidatesPending || candidatesUnavailable ? (
        <View style={{ gap: theme.spacing.xs }}>
          {picking ? (
            <>
              <TextField
                accessibilityLabel={`Search ${title.toLowerCase()}`}
                variant="search"
                value={search}
                onChangeText={changeSearch}
                onClear={() => changeSearch('')}
                clearAccessibilityLabel={`Clear ${title.toLowerCase()} search`}
                editable={!pending}
                placeholder={`Search by name`}
              />
              {candidatesPending && candidates.length === 0 ? (
                <Text variant="caption" tone="tertiary">
                  Loading…
                </Text>
              ) : candidatesUnavailable && candidates.length === 0 ? (
                <Text variant="caption" tone="tertiary">
                  {candidatesUnavailable === 'offline'
                    ? 'Names unavailable — go online, then retry above.'
                    : 'Names unavailable — retry the list above.'}
                </Text>
              ) : filteredCandidates.length === 0 ? (
                <Text variant="caption" tone="tertiary">
                  No {title.toLowerCase()} match “{search.trim()}”.
                </Text>
              ) : null}
              {visibleCandidates.map((item, index) => (
                <CandidateRow
                  key={item.id}
                  id={item.id}
                  label={item.label}
                  detail={item.detail}
                  selected={selectedSet.has(item.id)}
                  disabled={pending}
                  tabbable={index === candidateTabStopIndex && !pending}
                  rowIndex={index}
                  onRegisterNode={registerCandidateNode}
                  onKeyDownAt={onCandidateKeyDownAt}
                  onToggle={toggleCandidate}
                />
              ))}
              {filteredCandidates.length > visibleCount ? (
                <Button
                  label={`Show more ${title.toLowerCase()} (${filteredCandidates.length - visibleCount} more)`}
                  variant="ghost"
                  size="sm"
                  onPress={() =>
                    setPickerState((previous) => ({
                      ...previous,
                      visibleCount: previous.visibleCount + PICKER_PAGE_SIZE,
                    }))
                  }
                  disabled={pending}
                  style={{ alignSelf: 'flex-start' }}
                  accessibilityHint={`Shows more ${title.toLowerCase()} in this picker`}
                />
              ) : null}
              {error ? <ErrorState error={error} compact /> : null}
              <View style={styles.actionRow}>
                <Button
                  label="Cancel"
                  variant="ghost"
                  onPress={closePicker}
                  disabled={pending}
                  style={styles.action}
                />
                <Button
                  label={
                    selected.length === 0
                      ? 'Assign'
                      : `Assign ${selected.length} ${title === 'Keys' ? (selected.length === 1 ? 'key' : 'keys') : selected.length === 1 ? 'member' : 'members'}`
                  }
                  accessibilityLabel={`Assign ${selected.length} to ${guardrailName}`}
                  onPress={assignSelected}
                  disabled={selected.length === 0 || pending}
                  loading={pending}
                  style={styles.action}
                />
              </View>
            </>
          ) : (
            <Button
              label={`Assign ${title.toLowerCase()}`}
              variant="secondary"
              size="sm"
              accessibilityLabel={`Assign ${title.toLowerCase()} to ${guardrailName}`}
              onPress={() => setPickerState((previous) => ({ ...previous, picking: true }))}
              disabled={pending}
              style={{ alignSelf: 'flex-start' }}
              accessibilityHint={`Chooses which ${title.toLowerCase()} this guardrail governs`}
            />
          )}
        </View>
      ) : addControl === 'none' ? (
        <Text variant="caption" tone="tertiary">
          The organization has no members, so there is nobody to assign.
        </Text>
      ) : null}

      {error && !picking ? <ErrorState error={error} compact /> : null}
    </View>
  );
});

/* --------------------------------------------------------------- screen -- */

export default function GuardrailsScreen() {
  const epoch = useCredentialEpoch();
  const tier = useCredentialTier();
  // Epoch-keyed remount: a credential swap drops every piece of screen-local
  // state — loaded-extra pages, expanded cards, the editor — instead of
  // merging account A's rows into account B's list (<ByokScreen> does the
  // same). The in-flight load-more epoch guard alone was not enough: pages
  // already appended to `extraGuardrails` survived the swap and rendered
  // under the new account's header.
  return <GuardrailsScreenInner key={`${epoch}:${tier ?? 'none'}`} />;
}

function GuardrailsScreenInner() {
  const router = useRouter();
  const theme = useTheme();
  const tier = useCredentialTier();
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialHasProfile = useCredentialStore((s) => s.profile !== null);
  const credentialError = useCredentialError();
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const canManage = useCan('guardrails.manage');
  const queryClient = useQueryClient();
  const query = useGuardrails(tier, canManage);
  const online = useIsOnline();
  const offlinePending = isOfflinePending(query.isPending, query.fetchStatus, online);
  // Stagger the secondary reads behind the primary guardrails read (#9,
  // the Usage latch): the bulk assignment counts and the workspace roster
  // wait until the headline list settles (success *or* error), with a
  // bounded 3s fallback so a hung primary cannot strand them. The latch is
  // per credential episode (epoch + tier) — a reconnect re-keys every query
  // and that burst is staggered again. Counts render null-safely meanwhile
  // ("assignments unknown"), and default-ness reads unknown, never absent.
  const epoch = useCredentialEpoch();
  const latchEpisode = `${epoch}:${tier ?? 'none'}`;
  const [secondaryReady, setSecondaryReady] = useState(false);
  const [latchEpisodeSeen, setLatchEpisodeSeen] = useState(latchEpisode);
  // Render-phase adjustment (the Usage pattern): a new episode re-arms the
  // latch before the commit that would otherwise enable the secondary reads
  // on the new epoch's query keys.
  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setSecondaryReady(false);
  }
  const primarySettled = query.isSuccess || query.isError;
  // Same render-phase pattern for the settle itself: the latch flips before
  // the commit that renders the settled list, so the secondary reads enable
  // in that commit — after the primary fetch has already been issued/served.
  if (primarySettled && !secondaryReady) setSecondaryReady(true);
  useEffect(() => {
    if (!canManage || secondaryReady) return;
    const fallback = setTimeout(() => setSecondaryReady(true), 3_000);
    return () => clearTimeout(fallback);
  }, [canManage, secondaryReady, latchEpisode]);
  // One bulk read for every card's count, instead of two assignment
  // requests per card on mount. The per-guardrail detail lists live in the
  // cards, gated on expand.
  const countsQuery = useGuardrailAssignmentCounts(tier, canManage && secondaryReady);
  // Workspace names + default-guardrail ids, for the scope line and the
  // Default chip. One deduped read for the whole screen.
  const workspacesQuery = useWorkspaces(tier, canManage && secondaryReady);
  const [creating, setCreating] = useState(false);
  const [createOpenCount, setCreateOpenCount] = useState(0);
  const [editing, setEditing] = useState<Guardrail | null>(null);
  // Editor-sheet return focus: the sheet is keyed by open count (stable
  // across the close, fresh per open — a key derived from `editing` would
  // remount the sheet the moment it closes and kill the Modal's onDismiss
  // before focus can return). The target likewise survives the close via
  // `editReturnTarget`, set at open time.
  const [editOpenCount, setEditOpenCount] = useState(0);
  const [editReturnTarget, setEditReturnTarget] = useState<{ id: string; name: string } | null>(
    null
  );
  // Per-guardrail Edit-button invoker nodes (the workspaces
  // `budgetRowNodesRef` pattern): cards register their Edit host here, and
  // `handleEdit` copies the pressed card's node into the single ref the
  // editor Sheet receives as `returnFocus` — set in the event handler, not
  // read during render.
  const editInvokerNodesRef = useRef(new Map<string, View | null>());
  const editorReturnFocusRef = useRef<View | null>(null);
  const registerEditInvoker = useCallback((id: string, node: View | null) => {
    editInvokerNodesRef.current.set(id, node);
  }, []);

  // Picker state is screen state too (see `AssignmentPickerState`): a card
  // scrolled out of the window, or collapsed, unmounts its section, and
  // selections/search made before that must still be there on return.
  const [pickerStates, setPickerStates] = useState<Readonly<Record<string, AssignmentPickerState>>>(
    {}
  );
  const updatePickerState = useCallback(
    (pickerKey: string, updater: (previous: AssignmentPickerState) => AssignmentPickerState) => {
      setPickerStates((current) => {
        const previous = current[pickerKey] ?? DEFAULT_PICKER_STATE;
        const next = updater(previous);
        if (next === previous) return current;
        return { ...current, [pickerKey]: next };
      });
    },
    []
  );
  // Expanded cards are screen state (a Set of guardrail ids) so the rosters
  // below can be single screen-level reads, enabled only while at least one
  // card is expanded — collapsed, the screen still fires zero roster or
  // detail requests, exactly as the per-card reads did.
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const anyExpanded = expandedIds.size > 0;
  // The keys roster is picker data: it loads only once a picker actually
  // opens — assigned key rows carry `key_name`, so the join is cosmetic
  // there. The members roster is different (#6): assignment rows carry only
  // a `user_id`, so the roster join is the *functional* name source in the
  // plain expanded view, and gating it on picker-open showed raw user ids
  // indefinitely to anyone who merely expanded a card. It therefore loads
  // on any expand (never gated on bulk counts, which may be null/failed).
  const anyPickerOpen = Object.values(pickerStates).some((state) => state.picking);
  const rosterKeysQuery = useAllApiKeys(tier, canManage && anyPickerOpen);
  const rosterMembersQuery = useAllOrganizationMembers(
    tier,
    canManage && (anyExpanded || anyPickerOpen)
  );
  const rosterMembers = useMemo(() => rosterMembersQuery.data?.data, [rosterMembersQuery.data]);
  const keysRosterOfflinePending = isOfflinePending(
    rosterKeysQuery.isPending,
    rosterKeysQuery.fetchStatus,
    online
  );
  const membersRosterOfflinePending = isOfflinePending(
    rosterMembersQuery.isPending,
    rosterMembersQuery.fetchStatus,
    online
  );
  // Depend on the stable `refetch` alone: the whole query result is a fresh
  // proxy-paced object every render, so depending on it rebuilt these
  // callbacks every render and defeated every card's memo compare.
  const refetchKeysRoster = rosterKeysQuery.refetch;
  const refetchMembersRoster = rosterMembersQuery.refetch;
  const retryKeysRoster = useCallback(() => {
    void refetchKeysRoster();
  }, [refetchKeysRoster]);
  const retryMembersRoster = useCallback(() => {
    void refetchMembersRoster();
  }, [refetchMembersRoster]);

  const toggleExpanded = useCallback((guardrailId: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(guardrailId)) next.delete(guardrailId);
      else next.add(guardrailId);
      return next;
    });
  }, []);

  const handleEdit = useCallback((guardrail: Guardrail) => {
    editorReturnFocusRef.current = editInvokerNodesRef.current.get(guardrail.id) ?? null;
    setEditOpenCount((count) => count + 1);
    setEditReturnTarget({ id: guardrail.id, name: guardrail.name });
    setEditing(guardrail);
  }, []);

  // Delete confirmations are screen state, keyed by guardrail id, for the
  // same reason expandedIds is: the windowed list unmounts a card scrolled
  // beyond its window, and a card-local confirmation would reset to closed
  // on remount — a guard on a destructive action must not evaporate mid-pick.
  const [confirmingDeleteIds, setConfirmingDeleteIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  // Retained per-guardrail delete failures. Declared here, above both the
  // confirm-request and the delete mutation that write it.
  const [deleteErrors, setDeleteErrors] = useState<Readonly<Record<string, ApiError>>>({});
  const requestDeleteConfirm = useCallback((guardrailId: string) => {
    setConfirmingDeleteIds((current) => {
      if (current.has(guardrailId)) return current;
      const next = new Set(current);
      next.add(guardrailId);
      return next;
    });
    // Opening the confirmation clears the previous attempt's error (#17):
    // otherwise a failure from the last try is already showing before this
    // attempt has done anything — the BYOK confirm-open reset pattern.
    setDeleteErrors((current) => {
      if (!(guardrailId in current)) return current;
      const next = { ...current };
      delete next[guardrailId];
      return next;
    });
  }, []);
  const cancelDeleteConfirm = useCallback((guardrailId: string) => {
    setConfirmingDeleteIds((current) => {
      if (!current.has(guardrailId)) return current;
      const next = new Set(current);
      next.delete(guardrailId);
      return next;
    });
  }, []);

  const [extraGuardrails, setExtraGuardrails] = useState<Guardrail[]>([]);
  // When the extra pages were fetched (#13): page-1 refetches advance the
  // page-1 clock without re-reading extras, so the merged list's freshness
  // stamp is the min of the two, plus a "loaded earlier" suffix.
  const [extrasFetchUpdatedAt, setExtrasFetchUpdatedAt] = useState<number | null>(null);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadMoreStalled, setLoadMoreStalled] = useState(false);
  // Pagination generation (#17/#23, the BYOK pattern): bumped by refresh,
  // reconcile and mutation clears so a Load-more page landing late cannot
  // append onto a list that has moved on. The token identifies the live
  // load-more call so a stale call's `finally` cannot clear a newer call's
  // loading flag, and the in-flight ref makes a double-press single-flight
  // (state alone lags a render and let two pages append).
  const paginationGenerationRef = useRef(0);
  const loadMoreTokenRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const extraGuardrailsRef = useRef<Guardrail[]>([]);
  useEffect(() => {
    extraGuardrailsRef.current = extraGuardrails;
  }, [extraGuardrails]);
  /**
   * After a create, the local Load-more pagination state is stale authority:
   * `fetchedTotal` from an earlier page fetch would keep winning over the
   * invalidated first page's new total — a phantom shortfall (or a stranded
   * "no further guardrails") after the list changed. Clearing it makes the
   * refetched first page the sole authority (the BYOK pattern).
   */
  const reconcilePagination = useCallback(() => {
    paginationGenerationRef.current += 1;
    setFetchedTotal(null);
    setLoadMoreError(null);
    setLoadMoreExhausted(false);
    setLoadMoreStalled(false);
  }, []);
  // Delete is one screen-level mutation, but it is *shared*: a second
  // `mutate()` while one is in flight detaches the observer from the first
  // mutation and overwrites its per-call options, so the first delete's
  // onSuccess/onError would never fire. While a delete is pending every
  // card's Delete controls are therefore disabled (`deleteBusy` below) and
  // `handleDelete` refuses a second start outright. Failures are retained
  // per guardrail id here rather than sliced from the mutation's variables,
  // which a later delete would overwrite — card A's error must survive
  // card B's subsequent delete attempt.
  const remove = useDeleteGuardrail(tier);
  const removeMutate = remove.mutate;
  const removeIsPending = remove.isPending;
  const handleDelete = useCallback(
    (guardrailId: string, onDone: () => void) => {
      if (removeIsPending) return;
      setDeleteErrors((current) => {
        if (!(guardrailId in current)) return current;
        const next = { ...current };
        delete next[guardrailId];
        return next;
      });
      // The name is read at call time from the query cache (#11), not from
      // the render's `query.data`: depending on the whole list data recreated
      // this callback on every list change, defeating every visible card's
      // memo. `queryClient`/`tier`/`epoch` in the deps keep the lookup on this
      // credential's cache entry (and this screen remounts per epoch anyway).
      const cachedList = queryClient.getQueryData<{ data: Guardrail[]; totalCount: number | null }>(
        queryKeys.guardrails(tier, epoch)
      );
      const deletedName =
        [...(cachedList?.data ?? []), ...extraGuardrailsRef.current].find(
          (row) => row.id === guardrailId
        )?.name ?? 'guardrail';
      // A deleted (or already-gone) guardrail must leave every piece of
      // local pagination/expansion state: loaded-extra rows would otherwise
      // keep rendering as a zombie, expandable and re-deletable card.
      const pruneDeleted = () => {
        paginationGenerationRef.current += 1;
        setExtraGuardrails((current) => current.filter((row) => row.id !== guardrailId));
        setFetchedTotal(null);
        setLoadMoreError(null);
        setLoadMoreExhausted(false);
        setLoadMoreStalled(false);
        setExpandedIds((current) => {
          if (!current.has(guardrailId)) return current;
          const next = new Set(current);
          next.delete(guardrailId);
          return next;
        });
        setConfirmingDeleteIds((current) => {
          if (!current.has(guardrailId)) return current;
          const next = new Set(current);
          next.delete(guardrailId);
          return next;
        });
        setPickerStates((current) => {
          const keysKey = `${guardrailId}:keys`;
          const membersKey = `${guardrailId}:members`;
          if (!(keysKey in current) && !(membersKey in current)) return current;
          const next = { ...current };
          delete next[keysKey];
          delete next[membersKey];
          return next;
        });
      };
      removeMutate(guardrailId, {
        onSuccess: () => {
          pruneDeleted();
          onDone();
          void haptics.success();
          announce(`Deleted ${deletedName}`);
        },
        // A 404 settles as success in the delete hook's mutationFn, so this
        // runs only for genuine failures: retain the error per guardrail.
        onError: (error) => {
          setDeleteErrors((current) => ({
            ...current,
            [guardrailId]: toApiError(error),
          }));
        },
      });
    },
    [removeMutate, removeIsPending, queryClient, tier, epoch]
  );

  // Every open is a fresh sheet: the counter is part of the key, so the
  // second creation starts blank instead of pre-filled with the first —
  // fields and mutation errors alike (a remount resets both).
  const openCreate = useCallback(() => {
    setCreateOpenCount((count) => count + 1);
    setCreating(true);
  }, []);

  const guardrails = useMemo(() => {
    const page = query.data?.data ?? [];
    const seen = new Set(page.map((g) => g.id));
    return [...page, ...extraGuardrails.filter((g) => !seen.has(g.id))];
  }, [query.data, extraGuardrails]);
  const total =
    fetchedTotal !== null
      ? Math.max(fetchedTotal, query.data?.totalCount ?? 0)
      : (query.data?.totalCount ?? null);
  /**
   * Append the next page (by offset into the fetched set). An empty page
   * marks the list exhausted; a fully-duplicate page (offset drift after
   * concurrent edits) stalls honestly instead — the server total may still
   * say more exist, so claiming "no further" rows would be a lie (#7, the
   * BYOK pattern). The generation/token guards (#17) stop a page landing
   * after a refresh/reconcile from appending onto moved-on state, and stop
   * a double-press from double-appending.
   */
  const loadMoreGuardrails = useCallback(async () => {
    if (loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    loadMoreTokenRef.current += 1;
    const myToken = loadMoreTokenRef.current;
    const generationAtCall = paginationGenerationRef.current;
    const epochAtCall = useCredentialStore.getState().epoch;
    const baseLength = guardrails.length;
    setLoadingMore(true);
    setLoadMoreError(null);
    setLoadMoreStalled(false);
    try {
      const page = await fetchGuardrails({ offset: baseLength, limit: 100 });
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (paginationGenerationRef.current !== generationAtCall) return;
      const rows = page.data ?? [];
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const known = new Set(guardrails.map((g) => g.id));
      const fresh: Guardrail[] = [];
      for (const row of rows) {
        if (known.has(row.id)) continue;
        known.add(row.id);
        fresh.push(row);
      }
      if (rows.length === 0) {
        setLoadMoreExhausted(true);
      } else if (fresh.length === 0) {
        setLoadMoreStalled(true);
      } else {
        setExtraGuardrails((current) => [...current, ...fresh]);
        setExtrasFetchUpdatedAt(Date.now());
        const shown = baseLength + fresh.length;
        announce(`${shown} ${shown === 1 ? 'guardrail' : 'guardrails'} shown`);
      }
    } catch (error) {
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (paginationGenerationRef.current !== generationAtCall) return;
      setLoadMoreError(toApiError(error));
    } finally {
      if (loadMoreTokenRef.current === myToken) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [guardrails]);
  /**
   * Whether the list below is the whole account or one page of it.
   *
   * `/guardrails` is paged and this screen asks for one page (it sends no
   * `limit`), so the server's `total_count` can exceed the rows it sent. The
   * header states that total and the body renders those rows; without this the
   * screen quietly showed "250 guardrails" above 50 cards, on a surface whose
   * whole subject is account-wide policy. The shortfall is derived from the
   * response itself rather than from an assumed page size, which is the only
   * version of this that cannot be wrong.
   */
  const pageShortfall = total !== null && total > guardrails.length ? total - guardrails.length : 0;
  const zdrCount = guardrails.filter((g) => zdrProviders(g).length > 0).length;
  // Only a positive cap is a functioning cap (#18): a negative stored value
  // must not count toward "N capped" in the header summary.
  const cappedCount = guardrails.filter(
    (g) => typeof g.limit_usd === 'number' && g.limit_usd > 0
  ).length;

  /**
   * Bulk counts by guardrail id. *Known* only once the bulk read has
   * answered (`data !== undefined` — the query settles both sides together,
   * and cached data kept after a failed refetch still counts as known,
   * with the PartialNotice below carrying the retry).
   */
  const countsByGuardrailId = countsQuery.data?.byGuardrailId;
  const assignmentCountsFor = useCallback(
    (guardrailId: string): { keyCount: number; memberCount: number } | null => {
      if (countsByGuardrailId === undefined) return null;
      return countsByGuardrailId[guardrailId] ?? ZERO_ASSIGNMENT_COUNTS;
    },
    [countsByGuardrailId]
  );

  const workspaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const workspace of workspacesQuery.data ?? []) {
      if (workspace.id) map.set(workspace.id, workspace.name);
    }
    return map;
  }, [workspacesQuery.data]);

  const defaultGuardrailIds = useMemo(() => {
    const ids = new Set<string>();
    for (const workspace of workspacesQuery.data ?? []) {
      if (workspace.default_guardrail_id) ids.add(workspace.default_guardrail_id);
    }
    return ids;
  }, [workspacesQuery.data]);

  /**
   * Pull-to-refresh refreshes what the screen actually shows: the policy
   * list and every per-guardrail assignment cache (both live under the
   * `guardrails` prefix), the bulk counts, the workspace names, and the
   * key/member rosters an expanded card reads. Refetching only the headline
   * list left all of those stale under a fresh "Updated" stamp.
   */
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    // Snapshot the loaded pages (#23, the BYOK pattern): a failed or
    // paused-offline refetch must not destroy Load-more pages the user
    // already has. They are restored unless the guardrails query actually
    // landed fresh data (dataUpdatedAt advanced past refresh start — a
    // paused settle is not a success). Bumping the generation also
    // invalidates any in-flight Load-more page (#17).
    paginationGenerationRef.current += 1;
    const snapshot = {
      extras: extraGuardrailsRef.current,
      fetchedTotal,
      exhausted: loadMoreExhausted,
      error: loadMoreError,
      stalled: loadMoreStalled,
    };
    const epochAtStart = useCredentialStore.getState().epoch;
    const updatedAtAtStart = query.dataUpdatedAt;
    setExtraGuardrails([]);
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
    setLoadMoreError(null);
    setLoadMoreStalled(false);
    setRefreshing(true);
    try {
      // Targeted exact refetches, not broad prefix invalidations: with every
      // tab kept mounted, `['keys']`/`['organization']` would also refetch
      // warmed Keys/Members-tab queries and fetch-all walks this screen is
      // not showing. Expanded cards' assignment reads and the rosters join
      // only while a card is expanded. `settleOrPaused` keeps the spinner
      // from hanging forever on the paused-offline refetches.
      const epochNow = epochAtStart;
      const tasks: Promise<unknown>[] = [
        queryClient.refetchQueries({ queryKey: queryKeys.guardrails(tier, epochNow), exact: true }),
        queryClient.refetchQueries({
          queryKey: queryKeys.guardrailAssignmentCounts(tier, epochNow),
          exact: true,
        }),
        queryClient.refetchQueries({
          queryKey: ['workspaces', tier ?? 'none', epochNow],
          exact: true,
        }),
        ...(anyExpanded
          ? [
              refetchKeysRoster(),
              refetchMembersRoster(),
              // Both assignment keys per expanded card (#18): the members key
              // terminates in its own `'members'` segment after the epoch, so
              // the assignments prefix no longer reaches it.
              ...[...expandedIds].flatMap((id) => [
                queryClient.refetchQueries({
                  queryKey: queryKeys.guardrailAssignments(tier, id, epochNow),
                }),
                queryClient.refetchQueries({
                  queryKey: guardrailMemberAssignmentsKey(tier, id, epochNow),
                }),
              ]),
            ]
          : []),
      ];
      await settleOrPaused(queryClient, tasks);
      const landed = queryClient
        .getQueryCache()
        .find({ queryKey: queryKeys.guardrails(tier, epochAtStart), exact: true });
      const succeeded = landed !== undefined && landed.state.dataUpdatedAt > updatedAtAtStart;
      if (!succeeded) {
        setExtraGuardrails(snapshot.extras);
        setFetchedTotal(snapshot.fetchedTotal);
        setLoadMoreExhausted(snapshot.exhausted);
        setLoadMoreError(snapshot.error);
        setLoadMoreStalled(snapshot.stalled);
      }
    } catch {
      // Refetch failures surface on the queries themselves.
    } finally {
      setRefreshing(false);
    }
  }, [
    anyExpanded,
    expandedIds,
    queryClient,
    refetchKeysRoster,
    refetchMembersRoster,
    fetchedTotal,
    loadMoreExhausted,
    loadMoreError,
    loadMoreStalled,
    query.dataUpdatedAt,
    tier,
  ]);

  /**
   * One list row. Every input is a primitive, a screen-owned stable callback,
   * or data identity the queries themselves keep stable, so the memoized
   * card only re-renders when its own facts change — not on every screen
   * render (a collapsed card holds no subscriptions of its own to wake it).
   */
  // Stable primitives lifted out of the query/mutation result objects for
  // the dependency list below: depending on the objects themselves (fresh
  // identities every render) recreated this callback — and with it every
  // card's props — on every screen render, defeating the memo. The roster
  // arrays and roster failure flags are likewise passed only to the
  // expanded card: a collapsed card never reads them, and broadcasting a
  // roster landing to every visible card re-rendered the window for
  // nothing (the members roster is structuralSharing:false, so every
  // refetch would broadcast again).
  const rosterKeysData = rosterKeysQuery.data;
  const rosterKeysIsError = rosterKeysQuery.isError;
  const rosterMembersIsError = rosterMembersQuery.isError;
  const removeVariables = remove.variables;
  // The roster has landed (cached data kept after a failed refetch counts
  // as known, with the header's PartialNotice carrying that retry) (#22).
  const workspacesKnown = workspacesQuery.data !== undefined;
  const renderGuardrailItem = useCallback<ListRenderItem<Guardrail>>(
    ({ item }) => {
      const expanded = expandedIds.has(item.id);
      return (
        <GuardrailCard
          guardrail={item}
          tier={tier}
          assignmentCounts={assignmentCountsFor(item.id)}
          workspaceName={
            item.workspace_id ? (workspaceNameById.get(item.workspace_id) ?? null) : null
          }
          workspacesKnown={workspacesKnown}
          isDefault={workspacesKnown && defaultGuardrailIds.has(item.id)}
          expanded={expanded}
          online={online}
          rosterKeys={expanded ? rosterKeysData : undefined}
          rosterMembers={expanded ? rosterMembers : undefined}
          keysRosterOfflinePending={expanded ? keysRosterOfflinePending : false}
          membersRosterOfflinePending={expanded ? membersRosterOfflinePending : false}
          keysRosterFailed={expanded ? rosterKeysIsError : false}
          membersRosterFailed={expanded ? rosterMembersIsError : false}
          confirmingDelete={confirmingDeleteIds.has(item.id)}
          deleteBusy={removeIsPending}
          deletePending={removeIsPending && removeVariables === item.id}
          deleteError={deleteErrors[item.id] ?? null}
          keysPickerState={pickerStates[`${item.id}:keys`] ?? DEFAULT_PICKER_STATE}
          membersPickerState={pickerStates[`${item.id}:members`] ?? DEFAULT_PICKER_STATE}
          onEdit={handleEdit}
          onRegisterEditInvoker={registerEditInvoker}
          onToggleExpanded={toggleExpanded}
          onRetryKeysRoster={retryKeysRoster}
          onRetryMembersRoster={retryMembersRoster}
          onDelete={handleDelete}
          onRequestDeleteConfirm={requestDeleteConfirm}
          onCancelDeleteConfirm={cancelDeleteConfirm}
          onPickerStateChange={updatePickerState}
        />
      );
    },
    [
      tier,
      assignmentCountsFor,
      workspaceNameById,
      workspacesKnown,
      defaultGuardrailIds,
      expandedIds,
      online,
      rosterKeysData,
      rosterMembers,
      keysRosterOfflinePending,
      membersRosterOfflinePending,
      rosterKeysIsError,
      rosterMembersIsError,
      confirmingDeleteIds,
      pickerStates,
      deleteErrors,
      removeIsPending,
      removeVariables,
      handleEdit,
      registerEditInvoker,
      toggleExpanded,
      retryKeysRoster,
      retryMembersRoster,
      handleDelete,
      requestDeleteConfirm,
      cancelDeleteConfirm,
      updatePickerState,
    ]
  );

  const listItemSeparator = useCallback(
    () => (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ height: theme.spacing.md }}
      />
    ),
    [theme.spacing.md]
  );

  // Refreshes the policies listed below, which the header summarises.
  const summary = [
    offlinePending
      ? 'Offline — guardrails not loaded yet'
      : query.isPending
        ? 'Loading guardrails…'
        : query.isError && query.data === undefined
          ? 'Could not load guardrails — the account total is not known yet'
          : total !== null
            ? `${total} ${total === 1 ? 'guardrail' : 'guardrails'}`
            : `${guardrails.length} ${guardrails.length === 1 ? 'guardrail' : 'guardrails'}`,
    zdrCount > 0
      ? `${zdrCount} enforcing ZDR for at least one provider${pageShortfall > 0 ? ' of those shown' : ''}`
      : null,
    cappedCount > 0 ? `${cappedCount} capped${pageShortfall > 0 ? ' of those shown' : ''}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  // Stable primitives + refetches for the memoized list header/footer
  // below. Depending on the whole query objects would rebuild the header
  // element on every render (their identities are fresh proxies); the
  // header/footer are FlatList slots, so a recreated element re-renders
  // the list chrome even when every card bails out.
  const refetchGuardrails = query.refetch;
  const refetchCounts = countsQuery.refetch;
  const refetchWorkspaces = workspacesQuery.refetch;
  const queryIsPending = query.isPending;
  const queryIsError = query.isError;
  const queryHasData = query.data !== undefined;
  const queryDataUpdatedAt = query.dataUpdatedAt;
  // Merged-list freshness (#13): extras keep their own fetch time; the
  // stamp is the older of page-1 and extras so a page-1 refetch cannot
  // claim just-updated for rows it never re-read.
  const extrasOlder =
    extraGuardrails.length > 0 &&
    extrasFetchUpdatedAt !== null &&
    queryDataUpdatedAt > extrasFetchUpdatedAt;
  const mergedUpdatedAt =
    extrasOlder && extrasFetchUpdatedAt !== null
      ? Math.min(queryDataUpdatedAt, extrasFetchUpdatedAt)
      : queryDataUpdatedAt;
  const queryError = query.error as ApiError | null;
  const queryIsFetching = query.isFetching;
  const queryFetchStatus = query.fetchStatus;
  const countsIsError = countsQuery.isError;
  const countsIsFetching = countsQuery.isFetching;
  const countsFetchStatus = countsQuery.fetchStatus;
  const workspacesIsFetching = workspacesQuery.isFetching;
  const workspacesFetchStatus = workspacesQuery.fetchStatus;
  const guardrailsCount = guardrails.length;
  const listRefreshing = refreshing || (query.isRefetching && !query.isPending);
  // Cached-but-failed name refetches are NOT silent (#18): the notice fires
  // on `isError` regardless of retained cache — the freshness stamp must
  // never claim names were re-read when the refetch that would have
  // re-read them failed.
  const workspacesFailed = workspacesQuery.isError;
  const workspacesFailedCached = workspacesFailed && workspacesQuery.data !== undefined;
  // Loaded-empty: the EmptyState carries the sole primary CTA, so the
  // pinned block hides its Create button in exactly that state (#1).
  const showHeaderCreate =
    canManage &&
    !(!queryIsPending && guardrailsCount === 0 && !(queryIsError && queryHasData === false));

  // Everything above the cards that scrolls: the notices, loading/error/
  // empty states, the paging notice and the section title. The title,
  // summary and Create affordance live in the pinned block above the
  // FlatList (#1), so they stay reachable over a long list. The cards
  // themselves are the FlatList's rows (see below).
  const listHeader = useMemo(
    () => (
      <View style={{ gap: theme.spacing.xl }}>
        {canManage && countsIsError ? (
          <PartialNotice
            failedCount={1}
            noun="assignment count"
            onRetry={() => void refetchCounts()}
            retryAccessibilityLabel="Retry assignment count"
            busy={countsIsFetching}
            paused={countsFetchStatus === 'paused'}
          />
        ) : null}

        {canManage && workspacesFailed ? (
          <PartialNotice
            failedCount={1}
            phrase={
              workspacesFailedCached
                ? 'Workspace names failed to refresh — showing cached names'
                : 'Workspace names failed to load — scopes shown as not loaded yet'
            }
            onRetry={() => void refetchWorkspaces()}
            retryAccessibilityLabel="Retry workspace names"
            busy={workspacesIsFetching}
            paused={workspacesFetchStatus === 'paused'}
          />
        ) : null}

        <Text variant="callout" tone="secondary">
          The one surface that can refuse a request instead of merely charging for it.
        </Text>

        {!canManage ? <ManagementGate capability="guardrails.manage" /> : null}

        {canManage && queryIsPending ? (
          offlinePending ? (
            <ErrorState
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={() => void refetchGuardrails()}
              busy={queryIsFetching || queryFetchStatus === 'paused'}
              paused={queryFetchStatus === 'paused'}
            />
          ) : (
            <GuardrailCardSkeletons count={2} />
          )
        ) : null}

        {canManage && queryIsError && queryHasData === false ? (
          <ErrorState
            error={queryError as ApiError}
            onRetry={() => void refetchGuardrails()}
            busy={queryIsFetching || queryFetchStatus === 'paused'}
            paused={queryFetchStatus === 'paused'}
          />
        ) : null}

        {canManage && queryIsError && queryHasData ? (
          <PartialNotice
            failedCount={1}
            noun="refresh"
            onRetry={() => void refetchGuardrails()}
            retryAccessibilityLabel="Retry guardrails"
            busy={queryIsFetching}
            paused={queryFetchStatus === 'paused'}
          />
        ) : null}

        {canManage &&
        !queryIsPending &&
        guardrailsCount === 0 &&
        !(queryIsError && queryHasData === false) ? (
          <EmptyState
            title="No guardrails"
            body="A guardrail restricts which models, providers and data regions a set of keys may use, and can cap their spend. Without one, no guardrail restricts them — workspace budgets and each key's own cap can still limit spend."
            action={
              <Button
                label="Create guardrail"
                onPress={openCreate}
                leading={<Icon name="add" size={16} />}
              />
            }
          />
        ) : null}

        {canManage && pageShortfall > 0 ? (
          <Notice
            tone="info"
            title={`Showing ${guardrailsCount} of ${total} guardrails`}
            body={`OpenRouter pages this list and this screen reads one page per refresh, so ${pageShortfall} ${pageShortfall === 1 ? 'policy is' : 'policies are'} not listed here. They are enforced exactly as the ones shown — the list is a window on the account, not the whole of it. The counts above are of those shown. openrouter.ai pages through the rest.`}
          />
        ) : null}
        {canManage && !queryIsPending && guardrailsCount > 0 ? (
          <SectionHeader title={pageShortfall > 0 ? 'Guardrails shown' : 'All guardrails'} />
        ) : null}
      </View>
    ),
    [
      canManage,
      queryHasData,
      queryIsError,
      queryError,
      queryIsFetching,
      queryFetchStatus,
      countsIsError,
      countsIsFetching,
      countsFetchStatus,
      refetchCounts,
      workspacesFailed,
      workspacesFailedCached,
      workspacesIsFetching,
      workspacesFetchStatus,
      refetchWorkspaces,
      refetchGuardrails,
      offlinePending,
      queryIsPending,
      guardrailsCount,
      pageShortfall,
      total,
      openCreate,
      theme,
    ]
  );
  const listFooter = useMemo(
    () =>
      canManage && pageShortfall > 0 ? (
        <View style={{ gap: theme.spacing.sm, marginTop: theme.spacing.xl }}>
          {loadMoreError ? (
            <ErrorState error={loadMoreError} compact onRetry={() => void loadMoreGuardrails()} />
          ) : null}
          {!loadMoreExhausted ? (
            <>
              {loadMoreStalled ? (
                <Text variant="caption" tone="tertiary">
                  Load more returned rows already shown — refresh to reconcile.
                </Text>
              ) : null}
              <Button
                label="Load more guardrails"
                variant="secondary"
                block
                loading={loadingMore}
                disabled={loadingMore}
                onPress={() => void loadMoreGuardrails()}
                accessibilityHint="Fetches the next page of guardrails from OpenRouter"
              />
              {loadMoreStalled ? (
                <Button
                  label="Refresh guardrails"
                  variant="secondary"
                  size="sm"
                  onPress={() => void refresh()}
                  style={{ alignSelf: 'flex-start' }}
                  accessibilityHint="Refetches the first page so the list reconciles with the account"
                />
              ) : null}
            </>
          ) : (
            <Text variant="caption" tone="tertiary">
              OpenRouter returned no further guardrails.
            </Text>
          )}
        </View>
      ) : null,
    [
      canManage,
      pageShortfall,
      loadMoreError,
      loadMoreExhausted,
      loadMoreStalled,
      loadingMore,
      loadMoreGuardrails,
      refresh,
      theme,
    ]
  );
  const guardrailsListContentStyle = useMemo(
    () => [
      styles.listContent,
      {
        paddingTop: theme.spacing.sm,
        paddingHorizontal: theme.spacing.lg,
        paddingBottom: theme.spacing.huge,
      },
    ],
    [theme.spacing.sm, theme.spacing.lg, theme.spacing.huge]
  );
  const guardrailsRefreshControl = useMemo(
    () =>
      canManage ? (
        <RefreshControl
          refreshing={listRefreshing}
          onRefresh={() => void refresh()}
          tintColor={theme.colors.textTertiary}
          colors={[theme.colors.accent]}
          progressBackgroundColor={theme.colors.surfaceElevated}
        />
      ) : undefined,
    [canManage, listRefreshing, refresh, theme]
  );

  // Raw settled-checking triple (#16): keyed on the store's raw fields, not
  // `credentialPending && credentialError` — a failed first probe must reach
  // this retry instead of falling through to the Management gate below.
  if (credentialStatus === 'checking' && !credentialHasProfile && credentialError) {
    return (
      <Screen
        testID="guardrails-screen"
        onRefresh={() => void verifyCredential()}
        refreshTitle={undefined}
        refreshing={credentialVerifying}
      >
        <ErrorState
          error={credentialError}
          onRetry={() => void verifyCredential()}
          busy={credentialVerifying}
        />
      </Screen>
    );
  }
  if (credentialPending) {
    return (
      <Screen testID="guardrails-screen">
        <Stack.Screen options={{ title: 'Guardrails' }} />
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1" accessibilityRole="header">
            Guardrails
          </Text>
        </View>
        <GuardrailCardSkeletons count={2} />
      </Screen>
    );
  }
  if (credentialStatus === 'disconnected' || credentialStatus === 'invalid') {
    return (
      <Screen testID="guardrails-screen">
        <Stack.Screen options={{ title: 'Guardrails' }} />
        <NoKeyState
          headline={
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to manage guardrails.'
              : 'Connect an OpenRouter Management key to manage guardrails.'
          }
          primaryAction={
            <Button
              label="Connect a key"
              block
              onPress={() =>
                router.push({ pathname: '/connect', params: { intent: 'management' } })
              }
            />
          }
        />
      </Screen>
    );
  }

  return (
    <Screen
      scroll={false}
      testID="guardrails-screen"
      onRefresh={canManage ? refresh : undefined}
      refreshTitle={
        canManage && mergedUpdatedAt > 0 ? formatLastUpdated(mergedUpdatedAt) : undefined
      }
      refreshing={refreshing || (query.isRefetching && !query.isPending)}
    >
      <Stack.Screen options={{ title: 'Guardrails' }} />
      {/* Pinned above the list, outside it (#1, the BYOK/Keys precedent): over
          a long list a Create CTA inside the list header scrolls away and can
          only be reached by scrolling back to the top. The title stays
          reachable here with it. */}
      <View testID="guardrails-pinned" style={[styles.pinned, { paddingTop: theme.spacing.sm }]}>
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1" accessibilityRole="header">
            Guardrails
          </Text>
          <Text variant="caption" tone="tertiary" tabular>
            {canManage ? summary : 'Management key required'}
          </Text>
          {canManage ? (
            <FreshnessNote
              timestamp={mergedUpdatedAt || null}
              suffix={extrasOlder ? ' · some rows loaded earlier' : ''}
              error={queryHasData && queryIsError ? (queryError as ApiError) : null}
            />
          ) : null}
        </View>

        {showHeaderCreate ? (
          <Button
            label="Create guardrail"
            block
            onPress={openCreate}
            leading={<Icon name="add" size={18} />}
            accessibilityHint="Opens a form that creates a policy on OpenRouter"
          />
        ) : null}
      </View>

      <FlatList
        testID="guardrails-list"
        style={styles.flex}
        data={canManage ? guardrails : []}
        keyExtractor={guardrailKeyExtractor}
        renderItem={renderGuardrailItem}
        ItemSeparatorComponent={listItemSeparator}
        initialNumToRender={4}
        maxToRenderPerBatch={4}
        windowSize={5}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
        contentContainerStyle={guardrailsListContentStyle}
        refreshControl={guardrailsRefreshControl}
        ListHeaderComponent={listHeader}
        ListHeaderComponentStyle={{ paddingBottom: theme.spacing.md }}
        ListFooterComponent={listFooter}
      />

      <GuardrailSheet
        key={`create-${createOpenCount}`}
        visible={creating}
        onClose={(created) => {
          setCreating(false);
          if (created) reconcilePagination();
        }}
        existing={null}
      />
      <GuardrailSheet
        key={`edit-${editOpenCount}`}
        visible={editing !== null}
        returnFocusRef={editorReturnFocusRef}
        returnFocusLabel={editReturnTarget ? `Edit ${editReturnTarget.name}` : undefined}
        onClose={(updated) => {
          setEditing(null);
          // The page-1 cache is patched by the update hook; a Load-more row
          // lives outside it, so patch the matching extra with the response
          // or the card would keep showing the pre-edit policy indefinitely.
          if (updated) {
            setExtraGuardrails((current) =>
              current.map((row) => (row.id === updated.id ? updated : row))
            );
          }
        }}
        existing={editing}
      />
    </Screen>
  );
}

/* -------------------------------------------------------------- styles -- */

const styles = StyleSheet.create({
  flex: { flex: 1 },
  // The 640 cap mirrors `Screen`'s scroll-content cap (see members/workspaces):
  // pixel-identical at phone widths, readable on tablet/web where the
  // `scroll={false}` column would otherwise stretch the cards edge to edge.
  listContent: { maxWidth: 640, width: '100%', alignSelf: 'center' },
  // The pinned block mirrors the list's 640 cap so the title/CTA align with
  // the cards on tablet/web (the BYOK pinned precedent).
  pinned: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingBottom: 8,
    gap: 12,
  },
  actionRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  action: { flexGrow: 1, flexShrink: 1, flexBasis: 120 },
  segments: { flexDirection: 'row' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  flagRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagLabel: { flex: 1 },
});
