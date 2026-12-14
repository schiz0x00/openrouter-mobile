/**
 * Guardrails.
 *
 * A guardrail is the account's **policy layer**: it restricts which models,
 * providers and data regions a set of keys may reach, can cap their spend, and
 * can require zero data retention — scope choices a per-key cap cannot make,
 * which is why this app is a control panel rather than a dashboard.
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

import { useQueryClient } from '@tanstack/react-query';
import { Stack, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  BackHandler,
  findNodeHandle,
  FlatList,
  Platform,
  Pressable,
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
  useScaledLineHeight,
} from '../components/ui';
import { NO_KEY_HEADLINES } from '../components/ui/States';
import { ScreenRefreshControl } from '../components/ui/Screen';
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
  credentialWriteGuard,
  guardrailMemberAssignmentsKey,
  isAmbiguousCreateFailure,
  settleOrPaused,
  GUARDRAIL_ASSIGNMENTS_STALE_TIME,
  GUARDRAIL_COUNTS_STALE_TIME,
  ALL_API_KEYS_STALE_TIME,
  ALL_ORGANIZATION_MEMBERS_STALE_TIME,
  WORKSPACES_STALE_TIME,
} from '../hooks/queries';
import { queryKeys } from '../hooks/queryKeys';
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
  CAP_UNAVAILABLE_LABEL,
  decimalSeed,
  formatCap,
  formatMoney,
  NO_SPEND_CAP_LABEL,
  parseAmountInput,
} from '../lib/format/numbers';
import { currentWipeGeneration, isWipeGenerationCurrent } from '../lib/storage/clearAll';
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

/**
 * Short stable fragment of a long opaque id, for picker/assigned-row details.
 * Short test-fixture ids stay whole-name only — a fragment is for long ids.
 */
function fragmentOf(id: string): string | undefined {
  return id.length > 8 ? id.slice(0, 8) : undefined;
}

/** The cap with its reset period, e.g. `$100 / day`; a lifetime cap is `$100 total`. */
function formatCapWithPeriod(guardrail: Guardrail): string {
  if (!guardrail.limit_usd) return NO_SPEND_CAP_LABEL;
  const base = formatCap(guardrail.limit_usd);
  // A negative stored cap is invalid server data, not a functioning cap:
  // presenting `-$5.00 / daily` would read as containment that does not exist
  // (#18). It is also excluded from the capped count and the BYOK row below.
  // `formatCap` yields the shared unavailable label for it — returned bare,
  // before any period suffix, so an invalid cap never gains one.
  if (base === CAP_UNAVAILABLE_LABEL) return base;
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

/**
 * The sighted form of a read-only list (#11): the capped preview, mirroring
 * `PolicyFactRow`. Mounting the full multi-hundred-entry join as one Text
 * node cost the $150 phone a full Yoga layout of a multi-kilobyte paragraph
 * during the sheet slide-up; the full enumeration rides in the node's
 * accessibility label instead, so screen-reader users lose nothing.
 */
function describeListPreview(label: string, list: string[] | null | undefined): string {
  const state = listState(list);
  if (list === null || list === undefined) return `${label}: ${state.body}`;
  if (list.length === 0) return `${label}: ${state.body}`;
  return `${label}: ${listPreview(list)}`;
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
  // No cap part (#2): the card header's value column already states the cap
  // with its reset period, so repeating it here squeezed the ZDR and
  // assignment facts — the ones that define the card — out of the subtitle
  // at phone widths.
  const parts: string[] = [];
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
 * The stack title options, hoisted to module scope (#7, the members screen's
 * `MEMBERS_SCREEN_OPTIONS` pattern): an inline object literal recreated the
 * options identity on every render, so Expo Router's Screen re-dispatched
 * `navigation.setOptions` on every picker-search keystroke.
 */
const GUARDRAILS_SCREEN_OPTIONS = { title: 'Guardrails' } as const;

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
  // Scaled caption line (item #5 of the spill): the skeleton rows stand in
  // for caption text, whose line box scales with the user's type size — a
  // raw `theme.type.caption.lineHeight` under-reserved at 2x and the landed
  // card grew a scaled line taller than its placeholder.
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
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
              <Skeleton width="75%" height={captionHeight} />
            </View>
            <View style={{ paddingHorizontal: theme.spacing.lg, gap: 2 }}>
              <Skeleton width="45%" height={captionHeight} />
              <Skeleton width="30%" height={captionHeight} />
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
              <Skeleton width="35%" height={captionHeight} />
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
          with no boundary between them. "Set all" stays outside the group.
          `borderStrong` because this group sits on the Sheet's elevated
          ground, where the plain border token is ~1.03:1 in dark — no
          visible boundary at all (#0). */}
      <RowGroup borderTone="borderStrong">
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
    <RowGroup borderTone="borderStrong">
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
  // One merged caption line (#1): the unknown-region and no-region facts
  // were two stacked tertiary Texts; a single line keeps the selector's
  // consequence to one stop under the chips.
  const regionCaption =
    selectedUnknownRegions.length > 0
      ? `Also permits region${selectedUnknownRegions.length === 1 ? '' : 's'} not listed above: ${selectedUnknownRegions.join(', ')}. Turn one off to remove it.`
      : regions.length === 0
        ? lockdownSeed
          ? 'No region permitted — nothing is permitted. This guardrail currently permits no data region at all; selecting one lifts that lockdown.'
          : 'No region selected — OpenRouter’s default applies.'
        : null;
  return (
    <Field
      label="Data regions"
      hintPosition="belowLabel"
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
      {regionCaption ? (
        <Text variant="caption" tone="tertiary">
          {regionCaption}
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
        <Text
          variant="caption"
          tone="secondary"
          accessibilityLabel={describeList('Allowed models', existing.allowed_models)}
        >
          {describeListPreview('Allowed models', existing.allowed_models)}
        </Text>
        {existing.ignored_models && existing.ignored_models.length > 0 ? (
          <Text
            variant="caption"
            tone="secondary"
            accessibilityLabel={describeList('Ignored models', existing.ignored_models)}
          >
            {describeListPreview('Ignored models', existing.ignored_models)}
          </Text>
        ) : null}
        <Text
          variant="caption"
          tone="secondary"
          accessibilityLabel={describeList('Allowed providers', existing.allowed_providers)}
        >
          {describeListPreview('Allowed providers', existing.allowed_providers)}
        </Text>
        {existing.ignored_providers && existing.ignored_providers.length > 0 ? (
          <Text
            variant="caption"
            tone="secondary"
            accessibilityLabel={describeList('Ignored providers', existing.ignored_providers)}
          >
            {describeListPreview('Ignored providers', existing.ignored_providers)}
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
  onDismiss,
}: {
  visible: boolean;
  /** Success passes the saved record; a plain close passes nothing. */
  onClose: (saved?: Guardrail) => void;
  existing: Guardrail | null;
  /**
   * Fallback for a dismissal whose invoker no longer exists (the create
   * sheet opened from the empty state, whose button unmounted when the
   * created guardrail landed): `Sheet` chains return-focus first, then
   * this, so the caller can land on the screen title instead of a dead
   * node. Mirrors the delete Sheet's `onDismiss`.
   */
  onDismiss?: () => void;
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
  // Scaled caption line for the cap field's parsed-echo footer (below): at
  // 2x type the raw caption lineHeight under-reserved the always-mounted
  // echo slot, so the echo's scaled line box grew the field and shoved the
  // reset picker down by a scaled line (item #5 of the spill).
  const captionHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const tier = useCredentialTier();
  const create = useCreateGuardrail(tier);
  const update = useUpdateGuardrail(tier);
  const pending = create.isPending || update.isPending;

  // Server-named Retry-After (#20/#10, the BYOK pattern): the sheet renders
  // ErrorState without its own retry button, so the wait must gate the real
  // Create/Save. One timeout at the remaining wait (chunked at 60s so a far
  // deadline still re-arms if the error changes), re-armed on error change —
  // the sheet re-renders once at expiry instead of ticking every second for
  // the whole Retry-After wait.
  const [retryWaitNow, setRetryWaitNow] = useState(() => Date.now());
  const sheetError = (create.error ?? update.error) as ApiError | null;
  // Between timer fires `retryWaitNow` is stale (mount time), so this
  // render-derived remaining can overstate the wait — but only ever
  // overstate, so `retryWaiting` stays correctly true until the timer
  // below (which arms on a fresh `Date.now()` reading) fires and re-stamps.
  const retryRemainingMs = sheetError ? retryAfterRemainingMs(sheetError, retryWaitNow) : 0;
  const retryWaiting = retryRemainingMs > 0;
  useEffect(() => {
    if (!sheetError) return;
    const freshRemainingMs = retryAfterRemainingMs(sheetError, Date.now());
    if (freshRemainingMs <= 0) return;
    const id = setTimeout(() => setRetryWaitNow(Date.now()), Math.min(freshRemainingMs, 60_000));
    return () => clearTimeout(id);
  }, [sheetError, retryWaitNow]);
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
  const capInputRef = useRef<TextInput | null>(null);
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
      // Focus the first invalid field (#19): it is already mounted, so focus
      // lands now and survives the touched re-render. Announce here only
      // when that field's error was already showing — an untouched field's
      // new error announces itself on the transition (the TextField effect),
      // so announcing here too spoke the same error twice.
      const firstInvalidAlreadyShown = rawNameError ? nameTouched : capTouched;
      if (rawNameError) setNameTouched(true);
      if (rawCapError) setCapTouched(true);
      focusAccessibilityNode(rawNameError ? nameInputRef.current : capInputRef.current);
      if (firstInvalidAlreadyShown) announce(rawNameError ?? rawCapError ?? '');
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
    nameTouched,
    capTouched,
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
          ? 'Saved changes apply on OpenRouter to any keys or members this guardrail governs'
          : 'Policy is enforced by OpenRouter, not by this app'
      }
      onRequestClose={attemptClose}
      onBackRequest={attemptClose}
      onBlockedBack={() => announce('Please wait — still being sent')}
      returnFocus={returnFocusRef ? { ref: returnFocusRef, label: returnFocusLabel } : undefined}
      onDismiss={onDismiss}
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
            {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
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
                // Android's focus helper is a no-op for this return, so
                // without the announce TalkBack drops silently to the top
                // of the form — mirror the confirmation's opening announce
                // (the BYOK Keep-editing pattern).
                announce('Editing guardrail');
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
            hintPosition="belowLabel"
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
                    inputRef={capInputRef}
                    label="Cap amount (USD)"
                    value={capText}
                    onChangeText={changeCapText}
                    placeholder="e.g. 100"
                    keyboardType="decimal-pad"
                    // A one-line hint is always mounted when there is no
                    // error (the keys / key-detail cap-field precedent) so
                    // TextField captures its height and reserves the slot:
                    // the first validation error swaps into that reserved
                    // slot instead of mounting unreserved and shoving the
                    // reset picker down (#1). The hint is kept to one line
                    // at phone widths, matching the one-line error, so even
                    // the create flow — where choosing Cap it shows the
                    // error before the hint ever mounts — swaps between
                    // equal-height lines. The always-mounted footer below
                    // reserves the parsed-echo line the same way; neither
                    // reserve alone covers the other slot.
                    hint="Rejected once the cap is reached."
                    error={capError}
                    editable={unknownReset === null && !pending}
                    footer={
                      // Always-mounted slot at caption height (the keys.tsx
                      // precedent): mounting the echo only when the parse
                      // succeeds grew the field by a line on the first valid
                      // digit and shoved the reset picker down while typing.
                      <Text variant="caption" tone="tertiary" style={{ minHeight: captionHeight }}>
                        {parsedCap !== null ? '= ' + formatMoney(parsedCap) : ''}
                      </Text>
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
            {/* No action inside this notice: the only verified destination
                was the Keys settings page, which does not edit these lists,
                so a button here stranded the reader on the wrong settings
                page with no route onward. The notice stands as text. */}
            <Notice
              tone="info"
              compact
              title="Managed on the web"
              body={
                existing
                  ? 'Allowed and ignored lists, training flags and content filters are edited in the web editor. This app shows them but does not change them.'
                  : 'Allowed and ignored lists, training flags and content filters are managed in the web editor, not in this app.'
              }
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
  hintPosition = 'below',
  error,
  children,
}: {
  label: string;
  hint?: string;
  /**
   * Where the hint sits (#1): `'below'` (the default) renders it under all
   * the children, which detaches it from its control when the children are
   * a tall stack (the spend-cap amount + reset pickers, the region chips).
   * `'belowLabel'` keeps it attached to the label, directly above the
   * controls it describes; an error still renders below the children.
   */
  hintPosition?: 'below' | 'belowLabel';
  error?: string | null;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <Text variant="overline" tone="tertiary">
        {label}
      </Text>
      {hintPosition === 'belowLabel' && hint ? (
        <Text variant="caption" tone="tertiary">
          {hint}
        </Text>
      ) : null}
      {children}
      {error ? (
        <Text variant="caption" tone="danger">
          {error}
        </Text>
      ) : hintPosition === 'below' && hint ? (
        <Text variant="caption" tone="tertiary">
          {hint}
        </Text>
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------- guardrail card -- */

/**
 * The collapsed card's sighted facts (#11, mirroring BYOK's
 * `CredentialFacts` split): the header row, its description line and the
 * workspace scope line. Memoized on the guardrail + counts identities, so
 * a broadcast delete flight — which still re-renders the card shell and
 * the actions block below — never re-joins this block's strings. The
 * header accessibility label is memoized here on the guardrail itself,
 * exactly as BYOK memoizes its row label on the credential.
 */
const GuardrailCardFacts = memo(function GuardrailCardFacts({
  guardrail,
  assignmentCounts,
  workspaceName,
  workspacesKnown,
  showDefault,
}: {
  guardrail: Guardrail;
  assignmentCounts: { keyCount: number; memberCount: number } | null;
  workspaceName: string | null;
  workspacesKnown: boolean;
  showDefault: boolean;
}) {
  const theme = useTheme();
  const { capLabel, summary, headerLabel } = useMemo(() => {
    const capLabel = formatCapWithPeriod(guardrail);
    // The cap in words for the header's accessibility label (#2): the
    // sighted subtitle no longer repeats the cap the value column states,
    // but the one-stop header label must still carry it — '$100 / daily
    // cap', 'No spend cap', 'Cap unavailable' — or screen-reader users
    // lose the cap fact entirely.
    const capA11yLabel =
      capLabel === NO_SPEND_CAP_LABEL || capLabel === CAP_UNAVAILABLE_LABEL
        ? capLabel
        : `${capLabel} cap`;
    const summary = guardrailSummary(guardrail, assignmentCounts);
    return {
      capLabel,
      summary,
      // No description in the header label (#14): it already renders as the
      // next stop below the header row, so interpolating it here read the
      // same sentence twice in one screen-reader pass.
      headerLabel: `${guardrail.name}, ${capA11yLabel}, ${summary}${showDefault ? ', default guardrail for a workspace' : ''}`,
    };
  }, [guardrail, assignmentCounts, showDefault]);
  return (
    <>
      <ListRow
        title={guardrail.name}
        subtitle={summary}
        value={capLabel}
        valueTone={
          capLabel === NO_SPEND_CAP_LABEL || capLabel === CAP_UNAVAILABLE_LABEL
            ? 'tertiary'
            : 'primary'
        }
        accessibilityLabel={headerLabel}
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
      {/* The description is subordinate to the summary facts above it: the
          subtitle is caption/tertiary (ListRow's mapping), so the free-text
          line takes the same tertiary tone with a small step down from the
          row — secondary at the same inset read as stronger than the
          ZDR/assignment facts and as a wrapped third subtitle line. */}
      {guardrail.description ? (
        <View style={{ paddingHorizontal: theme.spacing.lg, marginTop: theme.spacing.xs }}>
          <Text variant="caption" tone="tertiary">
            {guardrail.description}
          </Text>
        </View>
      ) : null}

      {/* Separated from the description by a full spacing step and in the
          tertiary tone (#2): at the same variant/tone with no gap the scope
          line read as a wrapped continuation of the description. Without a
          description there is no step to take: ListRow's bottom padding
          already separates the line from the subtitle, and an unconditional
          margin doubled that gap (24dp of void under most cards). The id
          fragment shows only while the workspace name is unresolved (the
          BYOK precedent) — beside a known name it read as debug output. */}
      <View
        style={{
          paddingHorizontal: theme.spacing.lg,
          marginTop: guardrail.description ? theme.spacing.md : 0,
          gap: theme.spacing.xxs,
        }}
      >
        <Text variant="caption" tone="tertiary">
          {workspaceName ??
            (!guardrail.workspace_id
              ? 'Account-wide'
              : workspacesKnown
                ? 'Unknown workspace'
                : 'Workspace not loaded yet')}
        </Text>
        {guardrail.workspace_id && !workspaceName ? (
          <Text variant="mono" tone="tertiary">
            {guardrail.workspace_id.slice(0, 8)}
          </Text>
        ) : null}
      </View>
    </>
  );
});

/**
 * The expanded card's policy facts and assignment sections (#11): the
 * second facts block, rendered as the actions block's children between
 * the Edit/Show-details row and the danger zone, so the visual order is
 * unchanged while this (heavy) subtree stays memo-isolated from a delete
 * flight's broadcast re-render. Its derived strings — list states, ZDR
 * coverage, BYOK-counted wording and their accessibility labels — are
 * memoized on the guardrail itself.
 */
const GuardrailCardDetails = memo(function GuardrailCardDetails({
  guardrail,
  tier,
  online,
  rosterKeys,
  rosterMembers,
  keysRosterOfflinePending,
  membersRosterOfflinePending,
  keysRosterFailed,
  membersRosterFailed,
  keysRosterRetryAfterUntil,
  membersRosterRetryAfterUntil,
  keysRosterBusy,
  keysRosterPaused,
  membersRosterBusy,
  membersRosterPaused,
  keysAssignmentPending,
  membersAssignmentPending,
  keysAssignmentError,
  membersAssignmentError,
  keysPickerState,
  membersPickerState,
  showDefault,
  workspaceName,
  memberNameById,
  keyNameByHash,
  keyBaseCandidates,
  memberBaseCandidates,
  onRetryKeysRoster,
  onRetryMembersRoster,
  onPickerStateChange,
  onAssignKeys,
  onRemoveKeys,
  onAssignMembers,
  onRemoveMembers,
}: {
  guardrail: Guardrail;
  tier: CredentialTier | null;
  online: boolean;
  rosterKeys: ApiKey[] | undefined;
  rosterMembers: OrganizationMember[] | undefined;
  keysRosterOfflinePending: boolean;
  membersRosterOfflinePending: boolean;
  keysRosterFailed: boolean;
  membersRosterFailed: boolean;
  /** Roster Retry-After deadlines, forwarded to the assignment sections. */
  keysRosterRetryAfterUntil?: number;
  membersRosterRetryAfterUntil?: number;
  keysRosterBusy: boolean;
  keysRosterPaused: boolean;
  membersRosterBusy: boolean;
  membersRosterPaused: boolean;
  keysAssignmentPending: boolean;
  membersAssignmentPending: boolean;
  keysAssignmentError: ApiError | null;
  membersAssignmentError: ApiError | null;
  keysPickerState: AssignmentPickerState;
  membersPickerState: AssignmentPickerState;
  showDefault: boolean;
  workspaceName: string | null;
  /** Screen-level roster joins/base candidates (#8), forwarded below. */
  memberNameById: ReadonlyMap<string, string> | undefined;
  keyNameByHash: ReadonlyMap<string, string> | undefined;
  keyBaseCandidates: readonly PickerCandidate[] | undefined;
  memberBaseCandidates: readonly PickerCandidate[] | undefined;
  onRetryKeysRoster: () => void;
  onRetryMembersRoster: () => void;
  onPickerStateChange: (
    pickerKey: string,
    updater: (previous: AssignmentPickerState) => AssignmentPickerState
  ) => void;
  onAssignKeys: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onRemoveKeys: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onAssignMembers: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onRemoveMembers: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
}) {
  const theme = useTheme();
  const {
    models,
    providers,
    regions,
    zdrSubtitle,
    zdrValue,
    zdrValueTone,
    zdrA11yLabel,
    byokSubtitle,
    byokValue,
    byokA11yLabel,
  } = useMemo(() => {
    const zdrOn = zdrProviders(guardrail);
    const byokState = triState(guardrail.include_byok_in_budgets);
    // A usable cap is a positive one (#18): zero reads as no cap, and a
    // negative stored value is invalid data, not a functioning containment cap.
    const hasCap = typeof guardrail.limit_usd === 'number' && guardrail.limit_usd > 0;
    // A negative stored cap exists but is invalid — the header already says
    // 'Cap unavailable' for it, so this row must not claim 'No cap set' on
    // the same card.
    const capInvalid = typeof guardrail.limit_usd === 'number' && guardrail.limit_usd < 0;
    const zdrSubtitle =
      zdrOn.length > 0 ? `ZDR on for ${zdrOn.map(zdrDisplayName).join(', ')}` : 'ZDR off';
    const zdrValue =
      zdrOn.length === ZDR_PROVIDERS.length
        ? 'All listed'
        : zdrOn.length > 0
          ? `${zdrOn.length} of ${ZDR_PROVIDERS.length}`
          : 'Off';
    const byokSubtitle =
      byokState === 'unset' ? 'Not set — the account default applies.' : undefined;
    const byokValue = capInvalid
      ? CAP_UNAVAILABLE_LABEL
      : !hasCap
        ? 'No cap set'
        : byokState === 'on'
          ? 'Counted'
          : byokState === 'off'
            ? 'Not counted'
            : 'Not set';
    return {
      models: listState(guardrail.allowed_models),
      providers: listState(guardrail.allowed_providers),
      regions: listState(guardrail.allowed_data_regions),
      // 'ZDR on for …' (#6): the editor hedges 'where supported' for providers
      // that cannot honour ZDR, so the card must not assert enforcement.
      zdrSubtitle,
      zdrValue,
      // Partial coverage is not a success (#3): accent only at full coverage,
      // the warning tone for partial, secondary when off.
      zdrValueTone:
        zdrOn.length === ZDR_PROVIDERS.length
          ? ('accent' as const)
          : zdrOn.length > 0
            ? ('warning' as const)
            : ('secondary' as const),
      zdrA11yLabel: `Zero data retention, ${zdrSubtitle}, ${zdrValue}`,
      byokSubtitle,
      byokValue,
      byokA11yLabel: byokSubtitle
        ? `BYOK spend in this cap, ${byokSubtitle}, ${byokValue}`
        : `BYOK spend in this cap, ${byokValue}`,
    };
  }, [guardrail]);
  return (
    <>
      {/* ------------------------------------------------------ policy -- */}
      <RowGroup>
        <PolicyFactRow
          label="Models"
          stateLabel={models.label}
          stateTone={models.tone}
          stateShort={models.short}
          list={guardrail.allowed_models}
          ignored={guardrail.ignored_models}
        />
        <PolicyFactRow
          label="Providers"
          stateLabel={providers.label}
          stateTone={providers.tone}
          stateShort={providers.short}
          list={guardrail.allowed_providers}
          ignored={guardrail.ignored_providers}
        />
        <PolicyFactRow
          label="Data regions"
          stateLabel={regions.label}
          stateTone={regions.tone}
          stateShort={regions.short}
          list={guardrail.allowed_data_regions}
        />
        <ListRow
          title="Zero data retention"
          subtitle={zdrSubtitle}
          value={zdrValue}
          valueTone={zdrValueTone}
          accessibilityLabel={zdrA11yLabel}
        />
        <ListRow
          title="BYOK spend in this cap"
          subtitle={byokSubtitle}
          value={byokValue}
          valueTone="secondary"
          accessibilityLabel={byokA11yLabel}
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

      {/* The keys roster's offline-pending is gated on this card's own
              picker being open (#14): the roster read is disabled until a
              picker opens, so an unattempted read must never flip this
              section into "Offline — not read" when connectivity drops. */}
      <GuardrailExpandedAssignments
        guardrailId={guardrail.id}
        guardrailName={guardrail.name}
        isDefault={showDefault}
        workspaceName={workspaceName}
        tier={tier}
        online={online}
        rosterKeys={rosterKeys}
        rosterMembers={rosterMembers}
        keysRosterOfflinePending={keysPickerState.picking && keysRosterOfflinePending}
        membersRosterOfflinePending={membersRosterOfflinePending}
        keysRosterFailed={keysRosterFailed}
        membersRosterFailed={membersRosterFailed}
        keysRosterRetryAfterUntil={keysRosterRetryAfterUntil}
        membersRosterRetryAfterUntil={membersRosterRetryAfterUntil}
        keysRosterBusy={keysRosterBusy}
        keysRosterPaused={keysRosterPaused}
        membersRosterBusy={membersRosterBusy}
        membersRosterPaused={membersRosterPaused}
        keysAssignmentPending={keysAssignmentPending}
        membersAssignmentPending={membersAssignmentPending}
        keysAssignmentError={keysAssignmentError}
        membersAssignmentError={membersAssignmentError}
        onRetryKeysRoster={onRetryKeysRoster}
        onRetryMembersRoster={onRetryMembersRoster}
        keysPickerState={keysPickerState}
        membersPickerState={membersPickerState}
        memberNameById={memberNameById}
        keyNameByHash={keyNameByHash}
        keyBaseCandidates={keyBaseCandidates}
        memberBaseCandidates={memberBaseCandidates}
        onPickerStateChange={onPickerStateChange}
        onAssignKeys={onAssignKeys}
        onRemoveKeys={onRemoveKeys}
        onAssignMembers={onAssignMembers}
        onRemoveMembers={onRemoveMembers}
      />
    </>
  );
});

/**
 * The card's action blocks (#11, mirroring BYOK's `CredentialActions`):
 * the Edit / Show-details row, this card's expanded details (passed as
 * children, so they render between the buttons and the danger zone
 * exactly as before), and the Created line with the Delete trigger (the
 * confirmation itself is the screen-level delete Sheet, #0). This is the
 * only part of the card that receives the
 * broadcast `deleteBusy` / own-card `deletePending` props, so a delete
 * flight re-renders just this small block on every card — and the
 * safety property is preserved here: while any delete is in flight,
 * every card's Delete controls stay disabled. Its accessibility strings
 * are memoized on the guardrail itself, so the flight's re-render does
 * not re-join them either.
 */
const GuardrailCardActions = memo(function GuardrailCardActions({
  guardrail,
  expanded,
  deleteBusy,
  deletePending,
  onEdit,
  onRegisterEditInvoker,
  onRegisterDeleteInvoker,
  onToggleExpanded,
  onRequestDeleteConfirm,
  children,
}: {
  guardrail: Guardrail;
  expanded: boolean;
  /**
   * Whether *any* card's delete is in flight. While true, every card's
   * Delete trigger is disabled — a second `mutate()` on the shared observer
   * would detach it from the first delete and swallow that delete's
   * callbacks and error. The confirmation itself now lives in the screen's
   * delete Sheet (#0), so this block only ever renders the trigger.
   */
  deleteBusy: boolean;
  /** This card's own delete in flight (mutation variables === this id). */
  deletePending: boolean;
  onEdit: (guardrail: Guardrail) => void;
  onRegisterEditInvoker: (guardrailId: string, node: View | null) => void;
  /** Registers this card's Delete button host (#13) for Sheet return-focus. */
  onRegisterDeleteInvoker: (guardrailId: string, node: View | null) => void;
  onToggleExpanded: (guardrailId: string) => void;
  onRequestDeleteConfirm: (guardrailId: string, guardrailName: string) => void;
  children?: React.ReactNode;
}) {
  const theme = useTheme();

  const { editLabel, toggleText, toggleLabel, toggleHint, deleteLabel, createdLabel } =
    useMemo(() => {
      // No date, no line (#6): `formatTimestamp` returns '—' for a null or
      // unparseable `created_at`, and "Created —" read as a broken fact
      // sighted and to screen readers. The BYOK row guards the same way.
      const formattedCreated = formatTimestamp(guardrail.created_at);
      return {
        editLabel: `Edit ${guardrail.name}`,
        toggleText: expanded ? 'Hide details' : 'Show details',
        toggleLabel: `${expanded ? 'Hide' : 'Show'} details for ${guardrail.name}`,
        toggleHint: expanded
          ? 'Hides the policy details and the keys and members this guardrail applies to'
          : 'Shows the policy details and lists the keys and members this guardrail applies to',
        deleteLabel: `Delete ${guardrail.name}`,
        createdLabel: formattedCreated === '—' ? null : `Created ${formattedCreated}`,
      };
    }, [guardrail, expanded]);

  const handleRequestDeleteConfirm = useCallback(() => {
    onRequestDeleteConfirm(guardrail.id, guardrail.name);
  }, [guardrail.id, guardrail.name, onRequestDeleteConfirm]);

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

  const handleRegisterDeleteInvoker = useCallback(
    (node: View | null) => onRegisterDeleteInvoker(guardrail.id, node),
    [guardrail.id, onRegisterDeleteInvoker]
  );

  return (
    <>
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
          accessibilityLabel={editLabel}
          accessibilityHint="Opens the editor for this guardrail's policy"
        />
        <Button
          label={toggleText}
          accessibilityLabel={toggleLabel}
          variant="secondary"
          size="sm"
          onPress={handleToggleExpanded}
          disabled={deletePending}
          expanded={expanded}
          accessibilityHint={toggleHint}
        />
      </View>

      {children}
      {/* ---------------------------------------------------- danger -- */}
      <View
        style={{
          paddingHorizontal: theme.spacing.lg,
          paddingBottom: theme.spacing.md,
          gap: theme.spacing.sm,
        }}
      >
        {createdLabel ? (
          <Text variant="micro" tone="tertiary">
            {createdLabel}
          </Text>
        ) : null}
        {/* The confirmation lives in the screen-level delete Sheet (#0):
            an inline confirmation here grew downward from the trigger at
            the very bottom of the card — off-screen whenever the trigger
            was tapped in the lower half of the viewport. The Sheet anchors
            the decision (and its focus return, #13) to the viewport. */}
        <Button
          ref={handleRegisterDeleteInvoker}
          label="Delete guardrail"
          variant="destructive"
          size="sm"
          accessibilityLabel={deleteLabel}
          onPress={handleRequestDeleteConfirm}
          disabled={deleteBusy}
          loading={deletePending}
          style={{ alignSelf: 'flex-start' }}
          accessibilityHint="Asks for confirmation before deleting this guardrail"
        />
      </View>
    </>
  );
});

/**
 * One guardrail card. Memoized, and deliberately hook-free beyond local UI
 * state: it used to create ~9 query/mutation observers per card (detail
 * reads, both rosters, four assignment mutations, delete), so a list of N
 * guardrails mounted ~9N observers before the user touched anything.
 *
 * Now the collapsed card costs zero observers — its count comes from the
 * screen's one bulk grouping and the rosters are the screen's single reads,
 * enabled only while some card is expanded. The detail reads live in
 * `GuardrailExpandedAssignments`, mounted only while this card is expanded;
 * the assignment mutations are screen-level (like delete, below), because a
 * card collapsing mid-flight must not lose an outcome with its observers
 * (#12). Delete is the one
 * exception that stays visible collapsed, so it is a screen-level mutation:
 * while any delete is in flight every card's Delete trigger is disabled
 * (starting a second delete on the shared observer would supersede the
 * first and swallow its callbacks), each card reads only its own pending
 * slice, and failures are retained per guardrail id in screen state. The
 * delete confirmation and the assignment-picker state are likewise screen
 * state, keyed by guardrail id, because the virtualized list unmounts rows
 * scrolled beyond its window — card-local state would reset on remount,
 * dropping an open confirmation or a half-made picker selection.
 *
 * The card body is split (#11, the BYOK `CredentialFacts`/`CredentialActions`
 * pattern): `GuardrailCardFacts` and `GuardrailCardDetails` are memo-isolated
 * and never receive the broadcast `deleteBusy` prop, so one card's delete
 * flight re-renders only the small `GuardrailCardActions` block (which keeps
 * every card's Delete controls disabled for the flight) instead of
 * re-joining every visible card's facts.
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
  keysRosterRetryAfterUntil,
  membersRosterRetryAfterUntil,
  keysRosterBusy,
  keysRosterPaused,
  membersRosterBusy,
  membersRosterPaused,
  keysAssignmentPending,
  membersAssignmentPending,
  keysAssignmentError,
  membersAssignmentError,
  deleteBusy,
  deletePending,
  memberNameById,
  keyNameByHash,
  keyBaseCandidates,
  memberBaseCandidates,
  keysPickerState,
  membersPickerState,
  onEdit,
  onRegisterEditInvoker,
  onRegisterDeleteInvoker,
  onToggleExpanded,
  onRetryKeysRoster,
  onRetryMembersRoster,
  onRequestDeleteConfirm,
  onPickerStateChange,
  onAssignKeys,
  onRemoveKeys,
  onAssignMembers,
  onRemoveMembers,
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
  /** Roster Retry-After deadlines, forwarded to the assignment sections. */
  keysRosterRetryAfterUntil?: number;
  membersRosterRetryAfterUntil?: number;
  /**
   * Whether *any* card's delete is in flight. While true, every card except
   * the pending one's own confirm controls is disabled — a second
   * `mutate()` on the shared observer would detach it from the first delete
   * and swallow that delete's callbacks and error.
   */
  deleteBusy: boolean;
  /** This card's own delete in flight (mutation variables === this id). */
  deletePending: boolean;
  /**
   * Roster joins and base picker candidates, built once at screen level
   * (#8) and passed only while expanded; undefined on a collapsed card so
   * a roster landing never re-renders the collapsed window.
   */
  memberNameById: ReadonlyMap<string, string> | undefined;
  keyNameByHash: ReadonlyMap<string, string> | undefined;
  keyBaseCandidates: readonly PickerCandidate[] | undefined;
  memberBaseCandidates: readonly PickerCandidate[] | undefined;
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
  /** Registers the Delete trigger host for the delete Sheet's return-focus (#13). */
  onRegisterDeleteInvoker: (guardrailId: string, node: View | null) => void;
  onToggleExpanded: (guardrailId: string) => void;
  onRetryKeysRoster: () => void;
  onRetryMembersRoster: () => void;
  onRequestDeleteConfirm: (guardrailId: string, guardrailName: string) => void;
  onPickerStateChange: (
    pickerKey: string,
    updater: (previous: AssignmentPickerState) => AssignmentPickerState
  ) => void;
  /** Roster busy/paused flags for the sections' PartialNotices (#15). */
  keysRosterBusy: boolean;
  keysRosterPaused: boolean;
  membersRosterBusy: boolean;
  membersRosterPaused: boolean;
  /**
   * Screen-level assignment mutations (#12): pending is kind-wide (the
   * shared observer's — a second start is refused, the deleteBusy pattern),
   * errors are retained per guardrail id and kind in screen state.
   */
  keysAssignmentPending: boolean;
  membersAssignmentPending: boolean;
  keysAssignmentError: ApiError | null;
  membersAssignmentError: ApiError | null;
  onAssignKeys: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onRemoveKeys: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onAssignMembers: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onRemoveMembers: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
}) {
  const theme = useTheme();

  // While the roster is unknown, default-ness is not a fact yet (#22): the
  // chip and every "default guardrail" claim wait for the loaded roster.
  const showDefault = workspacesKnown && isDefault;

  // The shell only composes the memo-isolated blocks (#11): a broadcast
  // delete flight re-renders this shell (its `deleteBusy` prop flipped),
  // but the facts and details blocks bail out on their unchanged props
  // and only the small actions block re-renders — with every card's
  // Delete controls disabled for the flight, as before.
  return (
    <Surface level="base" style={{ gap: theme.spacing.sm }}>
      <GuardrailCardFacts
        guardrail={guardrail}
        assignmentCounts={assignmentCounts}
        workspaceName={workspaceName}
        workspacesKnown={workspacesKnown}
        showDefault={showDefault}
      />
      <GuardrailCardActions
        guardrail={guardrail}
        expanded={expanded}
        deleteBusy={deleteBusy}
        deletePending={deletePending}
        onEdit={onEdit}
        onRegisterEditInvoker={onRegisterEditInvoker}
        onRegisterDeleteInvoker={onRegisterDeleteInvoker}
        onToggleExpanded={onToggleExpanded}
        onRequestDeleteConfirm={onRequestDeleteConfirm}
      >
        {expanded ? (
          <GuardrailCardDetails
            guardrail={guardrail}
            tier={tier}
            online={online}
            rosterKeys={rosterKeys}
            rosterMembers={rosterMembers}
            keysRosterOfflinePending={keysRosterOfflinePending}
            membersRosterOfflinePending={membersRosterOfflinePending}
            keysRosterFailed={keysRosterFailed}
            membersRosterFailed={membersRosterFailed}
            keysRosterRetryAfterUntil={keysRosterRetryAfterUntil}
            membersRosterRetryAfterUntil={membersRosterRetryAfterUntil}
            keysRosterBusy={keysRosterBusy}
            keysRosterPaused={keysRosterPaused}
            membersRosterBusy={membersRosterBusy}
            membersRosterPaused={membersRosterPaused}
            keysAssignmentPending={keysAssignmentPending}
            membersAssignmentPending={membersAssignmentPending}
            keysAssignmentError={keysAssignmentError}
            membersAssignmentError={membersAssignmentError}
            keysPickerState={keysPickerState}
            membersPickerState={membersPickerState}
            showDefault={showDefault}
            workspaceName={workspaceName}
            memberNameById={memberNameById}
            keyNameByHash={keyNameByHash}
            keyBaseCandidates={keyBaseCandidates}
            memberBaseCandidates={memberBaseCandidates}
            onRetryKeysRoster={onRetryKeysRoster}
            onRetryMembersRoster={onRetryMembersRoster}
            onPickerStateChange={onPickerStateChange}
            onAssignKeys={onAssignKeys}
            onRemoveKeys={onRemoveKeys}
            onAssignMembers={onAssignMembers}
            onRemoveMembers={onRemoveMembers}
          />
        ) : null}
      </GuardrailCardActions>
    </Surface>
  );
});

/**
 * The expanded card's assignments: per-guardrail detail reads, with the
 * screen's rosters and assignment mutations passed down.
 *
 * Mounted only while its card is expanded, so collapsed cards create none
 * of the per-card detail observers. The mutations themselves are
 * screen-level (#12): collapsing or windowing this component away mid-flight
 * must not take the operation's outcome with it — pending is kind-wide and
 * errors are retained per guardrail+kind by the screen (the deleteErrors
 * pattern), sliced back per card here.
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
  keysRosterRetryAfterUntil,
  membersRosterRetryAfterUntil,
  onRetryKeysRoster,
  onRetryMembersRoster,
  keysPickerState,
  membersPickerState,
  memberNameById: sharedMemberNameById,
  keyNameByHash: sharedKeyNameByHash,
  keyBaseCandidates,
  memberBaseCandidates,
  onPickerStateChange,
  keysRosterBusy,
  keysRosterPaused,
  membersRosterBusy,
  membersRosterPaused,
  keysAssignmentPending,
  membersAssignmentPending,
  keysAssignmentError,
  membersAssignmentError,
  onAssignKeys: onAssignKeysFor,
  onRemoveKeys: onRemoveKeysFor,
  onAssignMembers: onAssignMembersFor,
  onRemoveMembers: onRemoveMembersFor,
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
  /**
   * The roster reads' own Retry-After deadlines, so a section retry that
   * re-runs a failed roster read waits out the roster's window as well as
   * the assignments read's (combined below, only while that side failed).
   */
  keysRosterRetryAfterUntil?: number;
  membersRosterRetryAfterUntil?: number;
  keysRosterBusy: boolean;
  keysRosterPaused: boolean;
  membersRosterBusy: boolean;
  membersRosterPaused: boolean;
  keysAssignmentPending: boolean;
  membersAssignmentPending: boolean;
  keysAssignmentError: ApiError | null;
  membersAssignmentError: ApiError | null;
  onRetryKeysRoster: () => void;
  onRetryMembersRoster: () => void;
  keysPickerState: AssignmentPickerState;
  membersPickerState: AssignmentPickerState;
  /** Screen-level roster joins/base candidates (#8); undefined until the
   * screen supplies them (collapsed cards never mount this component). */
  memberNameById: ReadonlyMap<string, string> | undefined;
  keyNameByHash: ReadonlyMap<string, string> | undefined;
  keyBaseCandidates: readonly PickerCandidate[] | undefined;
  memberBaseCandidates: readonly PickerCandidate[] | undefined;
  onPickerStateChange: (
    pickerKey: string,
    updater: (previous: AssignmentPickerState) => AssignmentPickerState
  ) => void;
  onAssignKeys: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onRemoveKeys: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onAssignMembers: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
  onRemoveMembers: (
    guardrailId: string,
    ids: string[],
    callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
  ) => void;
}) {
  const theme = useTheme();
  const assignments = useGuardrailAssignments(tier, guardrailId, true);
  // The four assignment mutations are screen-level (#12): this component
  // unmounts on collapse or FlatList windowing, and a mutation observer
  // local to it took its per-call success/error callbacks with it — the
  // picker reopened with no result and no error. At screen level the
  // callbacks survive the unmount, errors are retained per guardrail, and
  // success still clears the (screen-owned) picker state.

  const membersList = useMemo(() => rosterMembers ?? [], [rosterMembers]);
  // Roster joins and base candidates are screen-level now (#8): built once
  // per roster identity, shared by every expanded card and FlatList
  // remount. This card only Set-subtracts its own assigned ids below.
  const memberNameById = sharedMemberNameById ?? EMPTY_NAME_MAP;
  const keyNameByHash = sharedKeyNameByHash ?? EMPTY_NAME_MAP;
  const sharedKeys = keyBaseCandidates ?? EMPTY_CANDIDATES;
  const sharedMembers = memberBaseCandidates ?? EMPTY_CANDIDATES;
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

  // Assignment rows carry a `user_id` and nothing else, so the screen joins
  // them to names through the roster (`memberNameById`): an id the reader
  // cannot match to a person makes "who does this policy govern?"
  // unanswerable. A member the roster has not named reads as "Unknown
  // member" (#6) — the raw id never stands as a title; its fragment rides in
  // the row detail. Keys join by hash the same way (#4): an unnamed key
  // reads "Unnamed key", never its full hash.

  const assignedKeyIds = useMemo(
    () => new Set(assignedKeys.map((row) => row.key_hash)),
    [assignedKeys]
  );
  const assignedMemberIds = useMemo(
    () => new Set(assignedMembers.map((row) => row.user_id)),
    [assignedMembers]
  );

  // Per-card work is only the assigned-id subtraction (#8): candidate
  // objects (with pre-lowercased search text) are the screen's shared base
  // lists, so expanding a second card or a FlatList remount reuses them.
  const keyCandidates = useMemo(
    () => sharedKeys.filter((candidate) => !assignedKeyIds.has(candidate.id)),
    [assignedKeyIds, sharedKeys]
  );

  const memberCandidates = useMemo(
    () => sharedMembers.filter((candidate) => !assignedMemberIds.has(candidate.id)),
    [assignedMemberIds, sharedMembers]
  );

  const assignedKeyRows = useMemo(
    () =>
      assignedKeys.map((row) => ({
        id: row.key_hash,
        label:
          row.key_name?.trim() || row.key_label || keyNameByHash.get(row.key_hash) || 'Unnamed key',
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

  // Bound wrappers over the screen-level mutations (#12): stable identities
  // (guardrailId + the screen's stable handlers) so the memoized sections
  // keep their bail-out. The screen wrapper threads the server's own
  // changed-row count to onSuccess and retains failures per guardrail+kind,
  // clearing the slot when a new operation of that kind starts — the
  // displayed error is always the most recent operation's (#16).
  const handleAssignKeys = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) =>
      onAssignKeysFor(guardrailId, ids, callbacks),
    [guardrailId, onAssignKeysFor]
  );
  const handleRemoveKeys = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) =>
      onRemoveKeysFor(guardrailId, ids, callbacks),
    [guardrailId, onRemoveKeysFor]
  );
  const handleAssignMembers = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) =>
      onAssignMembersFor(guardrailId, ids, callbacks),
    [guardrailId, onAssignMembersFor]
  );
  const handleRemoveMembers = useCallback(
    (ids: string[], callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }) =>
      onRemoveMembersFor(guardrailId, ids, callbacks),
    [guardrailId, onRemoveMembersFor]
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
  // Each section retry re-runs up to two reads (the assignments list and,
  // while picking, the roster), so its wait is the later of the deadlines
  // those failed reads actually carry — a side that answered contributes
  // nothing, and a deadline whose error has cleared never gates the retry.
  const keysLoadRetryAfterUntil =
    Math.max(
      keysAssignmentsIsError && assignments.keys.error
        ? (toApiError(assignments.keys.error).retryAfterUntil ?? 0)
        : 0,
      keysRosterFailed ? (keysRosterRetryAfterUntil ?? 0) : 0
    ) || undefined;
  const membersLoadRetryAfterUntil =
    Math.max(
      membersAssignmentsIsError && assignments.members.error
        ? (toApiError(assignments.members.error).retryAfterUntil ?? 0)
        : 0,
      membersRosterFailed ? (membersRosterRetryAfterUntil ?? 0) : 0
    ) || undefined;
  const keysLoadFailed = useMemo(
    () =>
      keysAssignmentsIsError || (keysPickerState.picking && keysRosterFailed)
        ? { noun: 'key list', onRetry: retryKeysList, retryAfterUntil: keysLoadRetryAfterUntil }
        : null,
    [
      keysAssignmentsIsError,
      keysPickerState.picking,
      keysRosterFailed,
      retryKeysList,
      keysLoadRetryAfterUntil,
    ]
  );
  const membersLoadFailed = useMemo(
    () =>
      membersAssignmentsIsError || (membersPickerState.picking && membersRosterFailed)
        ? {
            noun: 'member list',
            onRetry: retryMembersList,
            retryAfterUntil: membersLoadRetryAfterUntil,
          }
        : null,
    [
      membersAssignmentsIsError,
      membersPickerState.picking,
      membersRosterFailed,
      retryMembersList,
      membersLoadRetryAfterUntil,
    ]
  );
  const offlineRetryKeys = useCallback(() => {
    void refetchKeysAssignments();
    // The roster half is picker data (#12): a manual refetch executes the
    // fetch-all walk even while the picker-gated query is disabled, so it
    // runs only when this card's picker is open (or the roster failed) —
    // the same condition as `retryKeysList` above. Members stay ungated:
    // their roster is the expanded view's name source.
    if (keysPickerState.picking || keysRosterFailed) onRetryKeysRoster();
  }, [refetchKeysAssignments, onRetryKeysRoster, keysPickerState.picking, keysRosterFailed]);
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
        pending={keysAssignmentPending}
        error={keysAssignmentError}
        isLoading={assignments.keys.isPending && !keysOfflinePending}
        offlinePending={keysOfflinePending}
        onOfflineRetry={offlineRetryKeys}
        retryBusy={assignments.keys.isFetching || keysRosterBusy}
        retryPaused={assignments.keys.fetchStatus === 'paused' || keysRosterPaused}
        loadFailed={keysLoadFailed}
        // Mirror the members wiring below: a loaded-empty keys roster is a
        // different fact from "everything is already assigned", and without
        // this flag the section showed neither an Assign button nor a reason.
        addControl={
          rosterKeys === undefined ? undefined : rosterKeys.length === 0 ? 'none' : undefined
        }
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
        pending={membersAssignmentPending}
        error={membersAssignmentError}
        isLoading={assignments.members.isPending && !membersOfflinePending}
        offlinePending={membersOfflinePending}
        onOfflineRetry={offlineRetryMembers}
        retryBusy={assignments.members.isFetching || membersRosterBusy}
        retryPaused={assignments.members.fetchStatus === 'paused' || membersRosterPaused}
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
const PolicyFactRow = memo(function PolicyFactRow({
  label,
  stateLabel,
  stateTone,
  stateShort,
  list,
  ignored,
}: {
  label: string;
  stateLabel: string;
  stateTone: 'neutral' | 'accent' | 'danger';
  stateShort: string;
  list: readonly string[] | null | undefined;
  ignored?: readonly string[] | null;
}) {
  const hasList = Boolean(list && stateLabel !== 'Default' && stateLabel !== 'None');
  // Full enumeration for assistive technology, capped preview for sighted
  // layout (#12): an allow-list can carry hundreds of ids, and mounting it
  // as one multi-kilobyte paragraph per card is layout the $150 phone pays
  // on every render for information the count chip already states. The row
  // is one grouped stop (#21), so screen-reader users hear the full list.
  // Memoized on the list identities (#9): the full joins exist only for the
  // accessibility label, and with hundreds of entries they must run once
  // per list — not per picker-search keystroke elsewhere on the screen.
  const fullBase = useMemo(
    () => (hasList && list ? list.join(', ') : stateShort),
    [hasList, list, stateShort]
  );
  const visibleBase = useMemo(
    () => (hasList && list ? listPreview(list) : stateShort),
    [hasList, list, stateShort]
  );
  const hasIgnored = Boolean(ignored && ignored.length > 0);
  // Exclusions on an empty allow-list are moot (#5): nothing is permitted
  // anyway, so naming them invites the misreading that removing an exclusion
  // would permit something. The clause is suppressed entirely for 'None',
  // and joined with a separator (never a bare space) in both forms.
  const showIgnored = hasIgnored && stateLabel !== 'None';
  const fullSubtitle = useMemo(
    () =>
      showIgnored && ignored
        ? stateLabel === 'Default'
          ? `OpenRouter default, with exclusions: ${ignored.join(', ')}`
          : `${fullBase} · Excluded: ${ignored.join(', ')}`
        : fullBase,
    [showIgnored, ignored, stateLabel, fullBase]
  );
  const subtitle = useMemo(
    () =>
      showIgnored && ignored
        ? stateLabel === 'Default'
          ? `OpenRouter default, with exclusions: ${listPreview(ignored)}`
          : `${visibleBase} · Excluded: ${listPreview(ignored)}`
        : visibleBase,
    [showIgnored, ignored, stateLabel, visibleBase]
  );
  const value = stateLabel === 'Default' ? undefined : stateLabel;
  // A ≤3-entry preview is shown in full, and three ordinary ids plus the
  // excluded clause overflow ListRow's default 2 subtitle lines mid-entry
  // at phone widths — with no expander anywhere sighted, the full list
  // existed only in the accessibility label. Raise the line budget with
  // the joined length instead (no new state in this memo row): ~36 caption
  // characters per line is the narrow-phone estimate (the subtitle shares
  // the row with the value column), capped at 8 so a pathological join
  // still bounds the cell.
  const subtitleLines = Math.min(8, Math.max(2, Math.ceil(subtitle.length / 36)));
  return (
    <ListRow
      title={label}
      subtitle={subtitle}
      subtitleLines={subtitleLines}
      accessibilityLabel={[label, fullSubtitle, value].filter(Boolean).join(', ')}
      value={value}
      valueTone={
        stateLabel === 'Default'
          ? 'secondary'
          : stateTone === 'accent'
            ? 'accent'
            : stateTone === 'danger'
              ? 'danger'
              : 'secondary'
      }
    />
  );
});

/** How many picker rows render before the user asks for more. */
const PICKER_PAGE_SIZE = 20;

/** Ceiling for both Show-more windows (#9): paging stops here instead of
 * growing a FlatList cell without bound (every picker keystroke would
 * reconcile every mounted row on a low-end phone). */
const PICKER_WINDOW_CAP = 100;

/** One picker candidate, pre-built at screen level (#8): label/detail plus
 * the pre-lowercased search text, shared by every expanded card. */
interface PickerCandidate {
  id: string;
  label: string;
  detail?: string;
  searchText: string;
}

/** Shared empty fallbacks for collapsed cards (#8): stable identities, so a
 * collapsed card's props never churn when the rosters land. */
const EMPTY_NAME_MAP: ReadonlyMap<string, string> = new Map();
const EMPTY_CANDIDATES: readonly PickerCandidate[] = [];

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
        // Unlike the BYOK pickers, this row floats in a padded section
        // rather than inside a clipping Surface, so its selected/pressed
        // washes and focus outline need their own radius to stay inside
        // the surrounding section's rounded corners.
        { borderRadius: theme.radius.md },
        // In-flight disabled rows take no hover/selected wash (#20): the
        // functional disable was announced to screen readers while sighted
        // rows stayed full-strength and hoverable-looking.
        selected && !disabled ? { backgroundColor: theme.colors.selectedSubtle } : null,
        !disabled && (pressed || (hovered && !selected))
          ? { backgroundColor: theme.colors.surfacePressed }
          : null,
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
      {disabled ? (
        // Visual-disabled tones without the inner ListRow's accessible
        // wrapper (#20): passing `disabled` to the inner ListRow would add a
        // second accessibility stop inside this Pressable. This mirrors the
        // inset ListRow layout with every text slot in the disabled tone.
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            minHeight: 56,
            paddingVertical: theme.spacing.md,
            gap: theme.spacing.md,
          }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text variant="body" tone="disabled" numberOfLines={2}>
              {label}
            </Text>
            {detail ? (
              <Text
                variant="caption"
                tone="disabled"
                numberOfLines={2}
                style={{ marginTop: theme.spacing.xxs }}
              >
                {detail}
              </Text>
            ) : null}
          </View>
          <Icon name={selected ? 'check' : 'add'} size={16} tone="disabled" />
        </View>
      ) : (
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
      )}
    </Pressable>
  );
});

/**
 * One assigned row (#9). Same memo contract as `CandidateRow`: primitive
 * props plus the section's stable callbacks. The remove confirmation is
 * the section-level Sheet below (#0), so this row only ever renders the
 * Remove trigger.
 */
const AssignedRow = memo(function AssignedRow({
  id,
  label,
  detail,
  disabled,
  onRequestRemove,
  onRegisterRemoveNode,
}: {
  id: string;
  label: string;
  detail?: string;
  disabled: boolean;
  onRequestRemove: (id: string) => void;
  /** Registers the row's Remove host so focus can return to it after Keep (#17). */
  onRegisterRemoveNode: (id: string, node: View | null) => void;
}) {
  // The remove confirmation is the section's viewport-anchored Sheet (#0),
  // not an inline block below this row: inline, it grew downward off-screen
  // whenever the row was tapped in the lower half of the viewport.
  const handleRequest = useCallback(() => onRequestRemove(id), [id, onRequestRemove]);
  const handleRegisterRemove = useCallback(
    (node: View | null) => onRegisterRemoveNode(id, node),
    [id, onRegisterRemoveNode]
  );
  return (
    <ListRow
      inset
      title={label}
      subtitle={detail}
      trailing={
        <Button
          ref={handleRegisterRemove}
          label="Remove"
          accessibilityLabel={`Remove ${label}`}
          variant="destructive"
          size="sm"
          onPress={handleRequest}
          disabled={disabled}
          testID={`unassign-${id}`}
          accessibilityHint={`Stops ${label} being governed by this guardrail`}
        />
      }
    />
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
  retryBusy,
  retryPaused,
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
  loadFailed?: { noun: string; onRetry: () => void; retryAfterUntil?: number } | null;
  /** Paused-offline pending reads: chip/notice say so instead of "Reading…". */
  offlinePending?: boolean;
  onOfflineRetry?: () => void;
  /**
   * Busy/paused for both PartialNotices' retries (#15), mirroring the screen
   * header notices: a retry whose read is in flight or paused offline must
   * render disabled, not as a live-looking no-op.
   */
  retryBusy?: boolean;
  retryPaused?: boolean;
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

  // Focus management (#17): every inline transition below replaces the
  // focused control — opening the picker unmounts its opener, Cancel
  // unmounts the search, the remove confirmation unmounts Remove — so
  // focus is moved explicitly, mirroring the delete-confirmation pattern
  // in GuardrailCard. Announcements alone left web focus on <body> and iOS
  // reset to the top of the screen.
  const searchInputRef = useRef<TextInput | null>(null);
  const openerRef = useRef<View | null>(null);
  const registerOpener = useCallback((node: View | null) => {
    openerRef.current = node;
  }, []);
  const removeNodeRefs = useRef(new Map<string, View | null>());
  const registerRemoveNode = useCallback((id: string, node: View | null) => {
    if (node) removeNodeRefs.current.set(id, node);
    else removeNodeRefs.current.delete(id);
  }, []);
  // The Remove host of the row whose confirmation Sheet is open, copied at
  // request time so the Sheet can return focus to it on dismiss (#0/#17) —
  // the section's invoker-map pattern, for the one sheet this section owns.
  const removeReturnFocusRef = useRef<View | null>(null);
  // State, not derived from `confirmingItem`: Keep clears `confirmingId`
  // before the Modal's slide-out completes, so a label derived from it is
  // already `undefined` when the latest-render dismissal handler runs and
  // the Android/web invoker announcement is skipped (the BYOK delete-label
  // pattern). Set at request time, never cleared.
  const [removeInvokerLabel, setRemoveInvokerLabel] = useState('Remove');
  const sheetTestID = `remove-assignment-${pickerKey}`;
  const sectionHeaderRef = useRef<React.ElementRef<typeof Text> | null>(null);
  // Set by Keep (cancelRemove) so the confirmingId transition returns focus
  // to that row's Remove; a confirmed removal clears confirmingId too, but
  // must not — its row is leaving, so success focuses the section header.
  const pendingRemoveFocusRef = useRef<string | null>(null);
  const prevPickingRef = useRef(picking);
  useEffect(() => {
    const wasPicking = prevPickingRef.current;
    prevPickingRef.current = picking;
    if (!wasPicking && picking) focusAccessibilityNode(searchInputRef.current);
    else if (wasPicking && !picking) focusAccessibilityNode(openerRef.current);
  }, [picking]);
  const prevConfirmingRef = useRef(confirmingId);
  useEffect(() => {
    const wasConfirming = prevConfirmingRef.current;
    prevConfirmingRef.current = confirmingId;
    if (wasConfirming === confirmingId) return;
    // Opening is the Sheet's job now (it focuses/announces its header on
    // presentation, #0); this effect only spends the Keep-it return below.
    if (!confirmingId && pendingRemoveFocusRef.current) {
      const targetId = pendingRemoveFocusRef.current;
      pendingRemoveFocusRef.current = null;
      focusAccessibilityNode(removeNodeRefs.current.get(targetId));
    }
  }, [confirmingId]);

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
        if (serverCount === 0) {
          // A zero over a non-empty selection is ambiguous after a client
          // retry-after-commit (the first attempt may have landed and the
          // retry then changed nothing): claiming "already assigned" would
          // be wrong when the assignment just took effect. Stay neutral —
          // the save succeeded and the counts re-read will show the truth.
          announce('Assignment saved — counts refreshing');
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
      removeReturnFocusRef.current = removeNodeRefs.current.get(id) ?? null;
      const item = assigned.find((row) => row.id === id);
      setRemoveInvokerLabel(item ? `Remove ${item.label}` : 'Remove');
      setPickerState((previous) => ({ ...previous, confirmingId: id }));
    },
    [pending, setPickerState, assigned]
  );

  const cancelRemove = useCallback(
    (id: string) => {
      // Focus returns to this row's Remove once the confirmation unmounts
      // (#17) — armed here, spent by the confirmingId effect above.
      pendingRemoveFocusRef.current = id;
      setPickerState((previous) => ({ ...previous, confirmingId: null }));
    },
    [setPickerState]
  );

  const confirmRemove = useCallback(
    (id: string, label: string) => {
      if (pending) return;
      setPickerState((previous) => ({ ...previous, confirmingId: null }));
      onRemove([id], {
        onSuccess: (serverCount) => {
          if (serverCount === 0) {
            // Same ambiguity as the assign zero-delta above: after a
            // retry-after-commit the removal may have just taken effect,
            // so don't claim it was already unassigned — the save
            // succeeded and the counts re-read will show the truth.
            announce('Removal saved — counts refreshing');
          } else {
            announce(`Removed ${label} from ${guardrailName}`);
          }
          // The row (and its Remove) is gone: land on the section header
          // instead of dropping focus (#17). Best-effort when the section
          // itself unmounted mid-flight — the header ref is then null.
          focusAccessibilityNode(sectionHeaderRef.current);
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
  const cappedVisibleCount = Math.min(visibleCount, PICKER_WINDOW_CAP);
  const visibleCandidates = filteredCandidates.slice(0, cappedVisibleCount);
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
  const visibleAssignedCount = Math.min(
    assignedWindow.resetKey === assignedResetKey ? assignedWindow.count : PICKER_PAGE_SIZE,
    PICKER_WINDOW_CAP
  );
  const visibleAssigned = assigned.slice(0, visibleAssignedCount);

  // Assigned-list search (#14): past the render cap the tail was unreachable
  // for removal — Show more stops at the cap and the picker subtracts
  // assigned ids, so subjects 101+ could never be unassigned from the app.
  // Filtering the already-loaded assigned rows (by label, detail or id)
  // keeps every row reachable while the render bound still caps what mounts.
  const [assignedSearch, setAssignedSearch] = useState('');
  const assignedQuery = assignedSearch.trim().toLowerCase();
  const searchingAssigned = assignedQuery.length > 0;
  const filteredAssigned = useMemo(
    () =>
      searchingAssigned
        ? assigned.filter((item) =>
            `${item.label} ${item.detail ?? ''} ${item.id}`.toLowerCase().includes(assignedQuery)
          )
        : assigned,
    [assigned, assignedQuery, searchingAssigned]
  );
  const renderedAssigned = searchingAssigned
    ? filteredAssigned.slice(0, PICKER_WINDOW_CAP)
    : visibleAssigned;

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

  // The row whose removal the Sheet confirms (#0): derived from the same
  // screen-owned confirmingId the rows already carried.
  const confirmingItem = confirmingId
    ? (assigned.find((item) => item.id === confirmingId) ?? null)
    : null;

  return (
    <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.sm }}>
      <View style={styles.flagRow}>
        <Text
          ref={sectionHeaderRef}
          variant="overline"
          tone="tertiary"
          style={styles.flagLabel}
          accessibilityRole="header"
          {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
          accessibilityLabel={`${title} for ${guardrailName}`}
        >
          {title}
        </Text>
        <Chip label={countChip.label} tone={countChip.tone} />
      </View>

      {loadFailed ? (
        <PartialNotice
          failedCount={1}
          noun={loadFailed.noun}
          onRetry={loadFailed.onRetry}
          busy={retryBusy}
          paused={retryPaused}
          disabledUntil={loadFailed.retryAfterUntil}
          announceOnMount
        />
      ) : offlinePending ? (
        <PartialNotice
          failedCount={1}
          noun={title === 'Keys' ? 'key list' : 'member list'}
          onRetry={() => onOfflineRetry?.()}
          busy={retryBusy}
          paused={retryPaused}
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

      {assigned.length > PICKER_WINDOW_CAP ? (
        <TextField
          accessibilityLabel={`Search assigned ${title.toLowerCase()}`}
          variant="search"
          value={assignedSearch}
          onChangeText={(text) => {
            if (pending) return;
            setAssignedSearch(text);
          }}
          onClear={() => setAssignedSearch('')}
          clearAccessibilityLabel={`Clear assigned ${title.toLowerCase()} search`}
          editable={!pending}
          placeholder="Search assigned"
        />
      ) : null}

      {searchingAssigned && filteredAssigned.length === 0 ? (
        <Text variant="caption" tone="tertiary">
          No assigned {title.toLowerCase()} match “{assignedSearch.trim()}”.
        </Text>
      ) : null}

      {renderedAssigned.map((item) => (
        <AssignedRow
          key={item.id}
          id={item.id}
          label={item.label}
          detail={item.detail}
          disabled={pending}
          onRequestRemove={requestRemove}
          onRegisterRemoveNode={registerRemoveNode}
        />
      ))}

      {searchingAssigned && filteredAssigned.length > PICKER_WINDOW_CAP ? (
        <Text variant="caption" tone="tertiary">
          {filteredAssigned.length - PICKER_WINDOW_CAP} more match — refine search.
        </Text>
      ) : null}

      {!searchingAssigned && assigned.length > visibleAssignedCount ? (
        visibleAssignedCount < PICKER_WINDOW_CAP ? (
          <Button
            label={`Show more assigned ${title.toLowerCase()} (${assigned.length - visibleAssignedCount} more)`}
            variant="ghost"
            size="sm"
            onPress={() =>
              setAssignedWindow({
                resetKey: assignedResetKey,
                count: Math.min(visibleAssignedCount + PICKER_PAGE_SIZE, PICKER_WINDOW_CAP),
              })
            }
            disabled={pending}
            style={{ alignSelf: 'flex-start' }}
            accessibilityHint={`Shows more assigned ${title.toLowerCase()} in this section`}
          />
        ) : (
          <Text variant="caption" tone="tertiary">
            {assigned.length - visibleAssignedCount} more assigned — showing the first{' '}
            {visibleAssignedCount}. Search above to find the rest.
          </Text>
        )
      ) : null}

      {candidates.length > 0 || picking || candidatesPending || candidatesUnavailable ? (
        <View style={{ gap: theme.spacing.xs }}>
          {picking ? (
            <>
              <TextField
                inputRef={searchInputRef}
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
              {filteredCandidates.length > cappedVisibleCount ? (
                cappedVisibleCount < PICKER_WINDOW_CAP ? (
                  <Button
                    label={`Show more ${title.toLowerCase()} (${filteredCandidates.length - cappedVisibleCount} more)`}
                    variant="ghost"
                    size="sm"
                    onPress={() =>
                      setPickerState((previous) => ({
                        ...previous,
                        visibleCount: Math.min(
                          previous.visibleCount + PICKER_PAGE_SIZE,
                          PICKER_WINDOW_CAP
                        ),
                      }))
                    }
                    disabled={pending}
                    style={{ alignSelf: 'flex-start' }}
                    accessibilityHint={`Shows more ${title.toLowerCase()} in this picker`}
                  />
                ) : (
                  <Text variant="caption" tone="tertiary">
                    {filteredCandidates.length - cappedVisibleCount} more — refine search.
                  </Text>
                )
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
              ref={registerOpener}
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
          {title === 'Keys'
            ? 'The account has no keys, so there is nothing to assign.'
            : 'The organization has no members, so there is nobody to assign.'}
        </Text>
      ) : null}

      {error && !picking ? <ErrorState error={error} compact /> : null}

      {/* Remove confirmation as a viewport-anchored Sheet (#0): the inline
          block it replaces grew downward from the tapped row, off-screen in
          the lower half of the viewport. Focus returns to the row's Remove
          on Keep (Sheet returnFocus + the pending-focus effect above) and
          lands on the section header after a successful removal. */}
      <Sheet
        visible={confirmingItem !== null}
        title={
          confirmingItem
            ? isDefault
              ? `Stop governing ${confirmingItem.label} directly?`
              : `Stop governing ${confirmingItem.label}?`
            : 'Stop governing?'
        }
        onRequestClose={() => {
          if (pending || !confirmingItem) return;
          cancelRemove(confirmingItem.id);
        }}
        onBlockedBack={() => announce('Please wait — still being sent')}
        dismissible={!pending}
        testID={sheetTestID}
        returnFocus={{
          ref: removeReturnFocusRef,
          label: removeInvokerLabel,
        }}
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="caption" tone="secondary">
            {isDefault
              ? `Removing this assignment will not necessarily end governance: as the default guardrail for ${defaultWorkspaceName ?? 'a workspace'}, this policy may still apply through the workspace.`
              : `It will no longer be restricted by ${guardrailName}.`}
          </Text>
          {/* Stacked block with the solid filledDanger Remove (#4): the
              pattern parity every other destructive sheet confirm uses —
              an outline destructive side-by-side with Keep read as a quiet
              secondary action for the same consequence class. */}
          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Keep"
              variant="secondary"
              block
              onPress={() => confirmingItem && cancelRemove(confirmingItem.id)}
              disabled={pending}
              testID={confirmingItem ? `keep-${confirmingItem.id}` : undefined}
            />
            <Button
              label="Remove"
              accessibilityLabel={confirmingItem ? `Remove ${confirmingItem.label}` : undefined}
              variant="destructive"
              filledDanger
              block
              onPress={() =>
                confirmingItem && confirmRemove(confirmingItem.id, confirmingItem.label)
              }
              disabled={pending}
              testID={confirmingItem ? `confirm-unassign-${confirmingItem.id}` : undefined}
              accessibilityHint={
                confirmingItem
                  ? `Stops ${confirmingItem.label} being governed by ${guardrailName}`
                  : undefined
              }
            />
          </View>
        </View>
      </Sheet>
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
  const editInvokerNodesRef = useRef(new Map<string, View>());
  const editorReturnFocusRef = useRef<View | null>(null);
  // Ref callbacks fire with null on unmount: delete the entry instead of
  // retaining it for the screen's lifetime (#11, the BYOK pattern) — the
  // map otherwise grows one permanent entry per guardrail ever rendered.
  const registerEditInvoker = useCallback((id: string, node: View | null) => {
    if (node) editInvokerNodesRef.current.set(id, node);
    else editInvokerNodesRef.current.delete(id);
  }, []);

  // The same invoker registry for card Delete triggers (#13): the screen's
  // delete Sheet returns focus to the pressed trigger on Keep, and falls
  // back to the pinned screen title when the trigger's card is gone
  // (a successful delete unmounts it).
  const deleteInvokerNodesRef = useRef(new Map<string, View>());
  const deleteReturnFocusRef = useRef<View | null>(null);
  const deleteInvokerIdRef = useRef<string | null>(null);
  const registerDeleteInvoker = useCallback((id: string, node: View | null) => {
    if (node) deleteInvokerNodesRef.current.set(id, node);
    else deleteInvokerNodesRef.current.delete(id);
  }, []);
  const screenTitleRef = useRef<React.ElementRef<typeof Text> | null>(null);
  const focusScreenTitle = useCallback(() => {
    focusAccessibilityNode(screenTitleRef.current);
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
  // Picker open order (#13): the hardware-back handler below closes the
  // last-opened picker, so the order pickers opened in is tracked here —
  // appended when a picker becomes picking, dropped when it closes.
  const pickerOpenOrderRef = useRef<string[]>([]);
  useEffect(() => {
    const openKeys = Object.entries(pickerStates)
      .filter(([, state]) => state?.picking === true)
      .map(([key]) => key);
    const kept = pickerOpenOrderRef.current.filter((key) => openKeys.includes(key));
    const added = openKeys.filter((key) => !kept.includes(key));
    pickerOpenOrderRef.current = [...kept, ...added];
  }, [pickerStates]);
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
  // Picker state is retained across collapse (selections/search survive),
  // so the gates below intersect `picking` with the *expanded* cards (#12):
  // a collapsed card's retained open picker must not keep the fetch-all
  // rosters enabled — or pull-to-refresh refetching them — for a picker UI
  // that is not even mounted. The same intersected flag drives the list's
  // `keyboardDismissMode` (#1): an open picker on a visible card owns the
  // keyboard, a collapsed one does not.
  const anyExpandedPickerOpen = [...expandedIds].some(
    (id) =>
      pickerStates[`${id}:keys`]?.picking === true ||
      pickerStates[`${id}:members`]?.picking === true
  );
  const anyExpandedKeysPickerOpen = [...expandedIds].some(
    (id) => pickerStates[`${id}:keys`]?.picking === true
  );
  const rosterKeysQuery = useAllApiKeys(tier, canManage && anyExpandedKeysPickerOpen);
  const rosterMembersQuery = useAllOrganizationMembers(tier, canManage && anyExpanded);
  const rosterMembers = useMemo(() => rosterMembersQuery.data?.data, [rosterMembersQuery.data]);

  // Screen-level roster derivations (#8): the name joins and base picker
  // candidates are guardrail-independent, so they are built once per roster
  // identity here instead of per expanded card (and again on every FlatList
  // remount of a scrolled-out card). Per card only the assigned-id
  // subtraction remains. An unnamed key joins as "Unnamed key" (#4) — the
  // full hash never stands as a key's name in any label chain.
  const sharedMemberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of rosterMembers ?? []) {
      if (member.id) map.set(member.id, memberName(member));
    }
    return map;
  }, [rosterMembers]);
  const sharedKeyNameByHash = useMemo(() => {
    const map = new Map<string, string>();
    for (const key of rosterKeysQuery.data ?? []) {
      if (key.hash) map.set(key.hash, key.name?.trim() || key.label || 'Unnamed key');
    }
    return map;
  }, [rosterKeysQuery.data]);
  const sharedKeyBaseCandidates = useMemo<PickerCandidate[]>(() => {
    const candidates: PickerCandidate[] = [];
    for (const key of rosterKeysQuery.data ?? []) {
      if (!key.hash) continue;
      const label = key.name?.trim() || key.label || 'Unnamed key';
      candidates.push({
        id: key.hash,
        label,
        detail: fragmentOf(key.hash),
        // Pre-lowercased once at build (#9).
        searchText: `${label} ${key.hash}`.toLowerCase(),
      });
    }
    return candidates;
  }, [rosterKeysQuery.data]);
  const sharedMemberBaseCandidates = useMemo<PickerCandidate[]>(() => {
    const candidates: PickerCandidate[] = [];
    for (const member of rosterMembers ?? []) {
      if (!member.id) continue;
      const label = memberName(member);
      candidates.push({
        id: member.id,
        label,
        detail: fragmentOf(member.id),
        searchText: `${label} ${member.id}`.toLowerCase(),
      });
    }
    return candidates;
  }, [rosterMembers]);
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
  // The headline list's own refetch, lifted beside the roster refetches so
  // pull-to-refresh can record its result (isSuccess + its own clock)
  // before `settleOrPaused` races it (#13) — and so the memoized list
  // header below depends on the stable function, not the query proxy.
  const refetchGuardrails = query.refetch;
  const retryKeysRoster = useCallback(() => {
    void refetchKeysRoster();
  }, [refetchKeysRoster]);
  const retryMembersRoster = useCallback(() => {
    void refetchMembersRoster();
  }, [refetchMembersRoster]);

  // Mirror ref so `toggleExpanded` keeps its stable identity (a dep on
  // `expandedIds` would recreate it — and break every card's memo — on
  // every expand/collapse anywhere on the screen).
  const expandedIdsRef = useRef(expandedIds);
  useEffect(() => {
    expandedIdsRef.current = expandedIds;
  }, [expandedIds]);
  const toggleExpanded = useCallback((guardrailId: string) => {
    const collapsing = expandedIdsRef.current.has(guardrailId);
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(guardrailId)) next.delete(guardrailId);
      else next.add(guardrailId);
      return next;
    });
    if (collapsing) {
      // Rebuild burst guard (#9): the candidate window lives in screen
      // picker state and survives collapse/remount, so a window grown by
      // Show-more taps would remount whole on re-expand. Reset the count
      // (only the count — search and selection are retained by design).
      setPickerStates((current) => {
        let next: Record<string, AssignmentPickerState> | null = null;
        for (const kind of ['keys', 'members'] as const) {
          const key = `${guardrailId}:${kind}`;
          const state = current[key];
          if (state && state.visibleCount !== PICKER_PAGE_SIZE) {
            // Explicit null guard before the dereference (TS18047): the
            // `??=` shorthand does not narrow `next` across loop
            // iterations under every compiler configuration.
            if (next === null) next = { ...current };
            next[key] = { ...state, visibleCount: PICKER_PAGE_SIZE };
          }
        }
        return next ?? current;
      });
    }
  }, []);

  const handleEdit = useCallback((guardrail: Guardrail) => {
    editorReturnFocusRef.current = editInvokerNodesRef.current.get(guardrail.id) ?? null;
    setEditOpenCount((count) => count + 1);
    setEditReturnTarget({ id: guardrail.id, name: guardrail.name });
    setEditing(guardrail);
  }, []);

  // The delete confirmation is screen state — the id whose delete Sheet is
  // open (#0) — for the same reason expandedIds is: the windowed list
  // unmounts a card scrolled beyond its window, and a card-local Sheet
  // would lose its focus-return/fallback wiring mid-decision. One pending
  // delete at a time is also the modal semantics: the Sheet covers the
  // list, so no second trigger is reachable while it is open.
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  // State, not derived from `pendingDeleteGuardrail`: Keep it clears
  // `pendingDeleteId` before the Modal's slide-out completes, so a label
  // derived from it is already `undefined` when the latest-render dismissal
  // handler runs and the invoker announcement is skipped (the BYOK
  // delete-label pattern). Set at request time, never cleared.
  const [deleteInvokerLabel, setDeleteInvokerLabel] = useState('Delete guardrail');
  // Retained per-guardrail delete failures. Declared here, above both the
  // confirm-request and the delete mutation that write it.
  //
  // Null-prototype backing (#13): server ids are untrusted, and on a plain
  // `{}` an id of `'__proto__'` finds `Object.prototype` on read (a phantom
  // non-ApiError deleteError before any attempt) and re-prototypes the map
  // on a spread-write (the real error lost). Every write rebuilds via
  // Object.assign onto Object.create(null) — the counts-map hardening —
  // and reads go through hasOwnProperty, so a hostile id is an ordinary
  // own property in both directions.
  const rebuildById = useCallback(
    <T,>(current: Readonly<Record<string, T>>, id: string, value: T | null): Record<string, T> => {
      const next: Record<string, T> = Object.assign(Object.create(null), current);
      if (value === null) delete next[id];
      else next[id] = value;
      return next;
    },
    []
  );
  const hasOwnId = useCallback(
    <T,>(record: Readonly<Record<string, T>>, id: string): boolean =>
      Object.prototype.hasOwnProperty.call(record, id),
    []
  );
  const [deleteErrors, setDeleteErrors] = useState<Readonly<Record<string, ApiError>>>(() =>
    Object.assign(Object.create(null), {})
  );
  // Retained per-guardrail+kind assignment failures, likewise null-prototype.
  // Declared beside `deleteErrors` (above the delete mutation) so a
  // successful delete can prune its slots in the same pass (#11).
  const [assignmentErrors, setAssignmentErrors] = useState<Readonly<Record<string, ApiError>>>(() =>
    Object.assign(Object.create(null), {})
  );
  const requestDeleteConfirm = useCallback(
    (guardrailId: string, guardrailName: string) => {
      // Copy the pressed trigger's node now (event-handler time, the
      // editor pattern) so the delete Sheet can return focus to it on
      // dismiss — Keep it (#13). A successful delete prunes the invoker
      // registration, and the Sheet's onDismiss falls back to the title.
      deleteReturnFocusRef.current = deleteInvokerNodesRef.current.get(guardrailId) ?? null;
      deleteInvokerIdRef.current = guardrailId;
      // The invoker's spoken name, threaded from the pressed card: the
      // label state outlives the pending-id clear that dismissing the
      // sheet performs.
      setDeleteInvokerLabel(`Delete ${guardrailName}`);
      setPendingDeleteId((current) => (current === guardrailId ? current : guardrailId));
      // Opening the confirmation clears the previous attempt's error (#17):
      // otherwise a failure from the last try is already showing before this
      // attempt has done anything — the BYOK confirm-open reset pattern.
      setDeleteErrors((current) =>
        hasOwnId(current, guardrailId) ? rebuildById(current, guardrailId, null) : current
      );
    },
    [rebuildById, hasOwnId]
  );
  const cancelDeleteConfirm = useCallback((guardrailId: string) => {
    setPendingDeleteId((current) => (current === guardrailId ? null : current));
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
  // Single-flight pull-to-refresh (#9, the BYOK pattern): declared with the
  // pagination refs (not beside `refresh` below) because Load more must
  // refuse to start while a refresh is in flight — a page fetched at the
  // pre-refresh offset would append onto a list the refresh is about to
  // replace, or be silently deleted by its extras drop.
  const refreshingRef = useRef(false);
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
      setDeleteErrors((current) =>
        hasOwnId(current, guardrailId) ? rebuildById(current, guardrailId, null) : current
      );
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
        setPendingDeleteId((current) => (current === guardrailId ? null : current));
        // Registry pruning (#11): the deleted guardrail's retained errors,
        // invoker registrations and Sheet return-focus target are dead
        // weight for the rest of the screen's life — drop them here.
        // Clearing the invoker registration is also what routes the Sheet's
        // onDismiss to its screen-title fallback (#13): the card (and its
        // Delete trigger) is leaving with the record.
        setDeleteErrors((current) =>
          hasOwnId(current, guardrailId) ? rebuildById(current, guardrailId, null) : current
        );
        setAssignmentErrors((current) => {
          const keysSlot = `${guardrailId}:keys`;
          const membersSlot = `${guardrailId}:members`;
          if (!hasOwnId(current, keysSlot) && !hasOwnId(current, membersSlot)) return current;
          const next: Record<string, ApiError> = Object.assign(Object.create(null), current);
          delete next[keysSlot];
          delete next[membersSlot];
          return next;
        });
        editInvokerNodesRef.current.delete(guardrailId);
        deleteInvokerNodesRef.current.delete(guardrailId);
        if (deleteInvokerIdRef.current === guardrailId) {
          deleteInvokerIdRef.current = null;
          deleteReturnFocusRef.current = null;
        }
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
          setDeleteErrors((current) => rebuildById(current, guardrailId, toApiError(error)));
        },
      });
    },
    [removeMutate, removeIsPending, queryClient, tier, epoch, rebuildById, hasOwnId]
  );

  // Assignment mutations are screen-level (#12), one shared observer per
  // kind like delete above: GuardrailExpandedAssignments unmounts on
  // collapse/windowing, and observers local to it lost their per-call
  // callbacks mid-flight (no outcome, a picker reopened into a blind
  // duplicate Assign). Here the per-call callbacks survive the unmount,
  // success still clears the screen-owned picker, and failures are retained
  // per guardrail+kind in null-prototype state — read back only by the
  // owning guardrail's section, so one card's pending/error never renders
  // on another. While any mutation of a kind is in flight, a second start
  // is refused outright: a re-mutate on the shared observer would detach it
  // from the first call and swallow its callbacks (the deleteBusy pattern),
  // and the sections render that kind-wide pending as their disabled state.
  const assignKeys = useAssignKeys(tier);
  const unassignKeys = useUnassignKeys(tier);
  const assignMembers = useAssignMembers(tier);
  const unassignMembers = useUnassignMembers(tier);
  const assignKeysMutate = assignKeys.mutate;
  const unassignKeysMutate = unassignKeys.mutate;
  const assignMembersMutate = assignMembers.mutate;
  const unassignMembersMutate = unassignMembers.mutate;
  const assignKeysPending = assignKeys.isPending;
  const unassignKeysPending = unassignKeys.isPending;
  const assignMembersPending = assignMembers.isPending;
  const unassignMembersPending = unassignMembers.isPending;
  const retainAssignmentError = useCallback(
    (slotKey: string, error: unknown) => {
      // Preserve the thrown message the way the old observer-slice did
      // (ErrorState reads `.message`): toApiError maps a non-ApiError Error
      // to generic 'unknown' copy, which would swallow a real failure's
      // wording. ApiErrors (the client's normal throw) pass through
      // untouched, as do its mapped offline/cancelled kinds.
      let retained: ApiError | null = null;
      if (error != null) {
        const converted = toApiError(error);
        retained =
          converted.kind === 'unknown' && error instanceof Error && error.message
            ? new ApiError({ kind: 'unknown', message: error.message, cause: error })
            : converted;
      }
      setAssignmentErrors((current) => rebuildById(current, slotKey, retained));
    },
    [rebuildById]
  );
  // The server's own changed-row count threads to the caller's onSuccess
  // (#16): the announcement reports what the server actually changed, not
  // the pick count. A non-number result passes undefined (pick-count
  // fallback in the caller).
  const handleAssignKeys = useCallback(
    (
      guardrailId: string,
      ids: string[],
      callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
    ) => {
      if (assignKeysPending || unassignKeysPending) return;
      const slotKey = `${guardrailId}:keys`;
      retainAssignmentError(slotKey, null);
      assignKeysMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: (error) => {
            retainAssignmentError(slotKey, error);
            callbacks?.onError?.();
          },
        }
      );
    },
    [assignKeysMutate, assignKeysPending, unassignKeysPending, retainAssignmentError]
  );
  const handleRemoveKeys = useCallback(
    (
      guardrailId: string,
      ids: string[],
      callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
    ) => {
      if (assignKeysPending || unassignKeysPending) return;
      const slotKey = `${guardrailId}:keys`;
      retainAssignmentError(slotKey, null);
      unassignKeysMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: (error) => {
            retainAssignmentError(slotKey, error);
            callbacks?.onError?.();
          },
        }
      );
    },
    [unassignKeysMutate, assignKeysPending, unassignKeysPending, retainAssignmentError]
  );
  const handleAssignMembers = useCallback(
    (
      guardrailId: string,
      ids: string[],
      callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
    ) => {
      if (assignMembersPending || unassignMembersPending) return;
      const slotKey = `${guardrailId}:members`;
      retainAssignmentError(slotKey, null);
      assignMembersMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: (error) => {
            retainAssignmentError(slotKey, error);
            callbacks?.onError?.();
          },
        }
      );
    },
    [assignMembersMutate, assignMembersPending, unassignMembersPending, retainAssignmentError]
  );
  const handleRemoveMembers = useCallback(
    (
      guardrailId: string,
      ids: string[],
      callbacks?: { onSuccess?: (count?: number) => void; onError?: () => void }
    ) => {
      if (assignMembersPending || unassignMembersPending) return;
      const slotKey = `${guardrailId}:members`;
      retainAssignmentError(slotKey, null);
      unassignMembersMutate(
        { guardrailId, ids },
        {
          onSuccess: (data) =>
            callbacks?.onSuccess?.(
              typeof data === 'number' && Number.isFinite(data) ? data : undefined
            ),
          onError: (error) => {
            retainAssignmentError(slotKey, error);
            callbacks?.onError?.();
          },
        }
      );
    },
    [unassignMembersMutate, assignMembersPending, unassignMembersPending, retainAssignmentError]
  );

  // Create-sheet return focus (#18), mirroring BYOK: both Create invokers
  // (pinned header, empty-state) register into one live node holder —
  // showHeaderCreate guarantees at most one is mounted at a time — and the
  // Sheet receives that holder itself, not a snapshot copied at open. A
  // snapshot taken from the empty-state button pointed at a detached node
  // once the created guardrail landed and the header button took its
  // place; the live holder tracks the swap (the BYOK pattern).
  const createInvokerNodeRef = useRef<View | null>(null);
  const registerCreateInvoker = useCallback((node: View | null) => {
    createInvokerNodeRef.current = node;
  }, []);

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
   * Append the next page (by offset into the fetched set) until the server
   * total is covered. A page that adds nothing (empty or fully-duplicate)
   * marks the list exhausted only when the known total is actually covered
   * by what is loaded; otherwise Load more stalls honestly (the total says
   * more exist) instead of claiming "no further" rows (#6, the BYOK
   * pattern). The generation/token guards (#17) stop a page landing after
   * a refresh/reconcile from appending onto moved-on state, and stop a
   * double-press from double-appending.
   */
  const loadMoreGuardrails = useCallback(async () => {
    if (loadingMoreRef.current) return;
    // Never start during a pull-to-refresh (#10, the BYOK pattern): the
    // refresh bumps the generation at its start and drops extras on
    // success, so a page fetched at the pre-refresh offset would either
    // be silently deleted by that drop or append past a missing middle
    // page (then stall). The Load-more button disables too.
    if (refreshingRef.current) return;
    loadingMoreRef.current = true;
    loadMoreTokenRef.current += 1;
    const myToken = loadMoreTokenRef.current;
    const generationAtCall = paginationGenerationRef.current;
    const epochAtCall = useCredentialStore.getState().epoch;
    // Capture the wipe generation too (#8/#22, the members/workspaces
    // twins): this direct fetch sits outside React Query, so
    // `clearAllLocalData`'s cancellation cannot reach it — the epoch check
    // alone only covers a swap whose keychain delete succeeded.
    const wipeGenerationAtCall = currentWipeGeneration();
    const baseLength = guardrails.length;
    // Bind the fetch to the shared credential guard signal: the client's
    // retry loop pins the credential and replays it across backoff sleeps,
    // so without a signal a wipe/disconnect mid-backoff still fired the
    // next attempt presenting the wiped credential.
    const guard = credentialWriteGuard();
    setLoadingMore(true);
    setLoadMoreError(null);
    setLoadMoreStalled(false);
    try {
      const page = await fetchGuardrails({ offset: baseLength, limit: 100 }, guard.signal);
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (!isWipeGenerationCurrent(wipeGenerationAtCall)) return;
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
      if (fresh.length === 0) {
        // Nothing new (empty page, or fully-duplicate via offset drift):
        // exhausted only when the known total — this page's total-count if
        // reported, else the previously fetched total — is covered by the
        // loaded count. The old empty-page branch claimed exhaustion
        // without consulting the total fetched moments earlier, stranding
        // the shortfall behind "no further guardrails" (#6).
        const knownTotal = page.totalCount ?? fetchedTotal;
        if (knownTotal !== null && knownTotal <= baseLength + fresh.length) {
          setLoadMoreExhausted(true);
        } else {
          setLoadMoreStalled(true);
        }
      } else {
        // Dedupe INSIDE the functional append (#7, the BYOK pattern),
        // against the extras as they are now — not only against the list
        // captured at press: a concurrent append of this same page would
        // otherwise let the stale-closure check wave it straight through
        // a second time.
        setExtraGuardrails((current) => {
          const existing = new Set(current.map((guardrail) => guardrail.id));
          return [...current, ...fresh.filter((row) => !existing.has(row.id))];
        });
        setExtrasFetchUpdatedAt(Date.now());
        const shown = baseLength + fresh.length;
        announce(`${shown} ${shown === 1 ? 'guardrail' : 'guardrails'} shown`);
      }
    } catch (error) {
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (!isWipeGenerationCurrent(wipeGenerationAtCall)) return;
      if (paginationGenerationRef.current !== generationAtCall) return;
      setLoadMoreError(toApiError(error));
    } finally {
      guard.dispose();
      if (loadMoreTokenRef.current === myToken) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [guardrails, fetchedTotal]);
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
  // One combined pass (#10), memoized on the merged list: two filter scans
  // per guardrail on every screen render (each picker keystroke included)
  // allocated and walked the whole account list for two header integers.
  // Only a positive cap is a functioning cap (#18): a negative stored value
  // must not count toward "N capped" in the header summary.
  const { zdrCount, cappedCount } = useMemo(() => {
    let zdr = 0;
    let capped = 0;
    for (const g of guardrails) {
      if (zdrProviders(g).length > 0) zdr += 1;
      if (typeof g.limit_usd === 'number' && g.limit_usd > 0) capped += 1;
    }
    return { zdrCount: zdr, cappedCount: capped };
  }, [guardrails]);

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
  // Single-flight pull-to-refresh (#9, the BYOK pattern): the synchronous
  // `refreshingRef` (declared with the pagination refs above), set before
  // any await, so a second press (the stalled-state footer Refresh is
  // enabled even mid-refresh) can never race the first refresh's settle.
  const refresh = useCallback(async () => {
    if (refreshingRef.current) return;
    // Server Retry-After gate (#0/#13, the BYOK pattern): this handler
    // unconditionally refetches the headline guardrails read, so every pull
    // path that lands here (the Screen pull, the list pull, the stalled
    // footer Refresh) must refuse inside that read's named window instead
    // of earning a fresh full-length 429. `query.error` directly — the
    // `queryError` alias is declared below this callback. Secondary reads
    // keep their own PartialNotice waits (they are stale-gated below and
    // are not what this deadline names), and the credential deadline is
    // not used: `refresh()` does not re-verify. The controls also disable
    // via `refreshDisabledUntil`; this in-handler gate is the correctness
    // layer for paths that can still invoke it (iOS strips `enabled`).
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) return;
    refreshingRef.current = true;
    // Bumping the generation still invalidates any in-flight Load-more
    // page fetched against the pre-refresh offset (#17) — but the loaded
    // pages themselves are NOT cleared up front (#9): clearing dropped
    // the list to page 1 for the whole refresh (counts flap, scroll
    // clamps, rows remount), and a blind snapshot restore on failure then
    // stomped mid-refresh deletes (pruneDeleted) and appends,
    // resurrecting deleted guardrails. The merge above already dedupes
    // by id with the fresh page winning, so keeping extras through the
    // refetch is safe: on success they are dropped below, on failure
    // everything simply stays as it currently is — including anything a
    // mid-window mutation changed, which is exactly right. Success is
    // judged from the refetch promise's own resolution, recorded below
    // BEFORE `settleOrPaused` races it against the paused promise
    // (#13): the old cache-clock test (`dataUpdatedAt` advanced) was
    // defeated by any mutation writing the list cache during the refresh
    // window (a guardrail update also advances `dataUpdatedAt`), which
    // read as "landed" even when the refetch paused offline. Cache clock
    // is now only a secondary signal alongside recorded fetch success.
    paginationGenerationRef.current += 1;
    const epochAtStart = useCredentialStore.getState().epoch;
    const updatedAtAtStart = query.dataUpdatedAt;
    setRefreshing(true);
    try {
      // Targeted exact refetches, not broad prefix invalidations: with every
      // tab kept mounted, `['keys']`/`['organization']` would also refetch
      // warmed Keys/Members-tab queries and fetch-all walks this screen is
      // not showing. Expanded cards' assignment reads and the rosters join
      // only while a card is expanded. `settleOrPaused` keeps the spinner
      // from hanging forever on the paused-offline refetches.
      const epochNow = epochAtStart;
      // Record the guardrails refetch's own outcome before racing it
      // against pause: a paused/never-resolved refetch leaves this false
      // (not succeeded), a resolved-with-error result records isSuccess
      // false, and only a genuine success records true. Mutation writes
      // to the cache during the window cannot forge it (#13).
      let refetchSucceeded = false;
      let refetchDataUpdatedAt: number | null = null;
      const trackedGuardrailsRefetch = refetchGuardrails()
        .then((result) => {
          // Record the result's OWN clock at resolution, not the cache's
          // later clock: a mutation cancelling this refetch resolves it
          // with the pre-write snapshot (isSuccess can even read true off
          // cached data), while its own later cache writes must not be
          // able to forge a "landed" verdict.
          refetchSucceeded = result.isSuccess;
          refetchDataUpdatedAt = result.dataUpdatedAt;
          return result;
        })
        .catch(() => undefined);
      // Secondary reads are stale-gated (#10): counts, workspaces, both
      // rosters and the per-guardrail assignment walks all carry a
      // `staleTime` in their hooks, and an unconditional `refetchQueries` /
      // manual refetch bypasses it — every pull re-spent dozens of paged
      // requests on data fetched seconds ago. Only the headline guardrails
      // refetch above is unconditional (it is the explicit gesture); each
      // secondary task joins only when its cache entry is older than that
      // hook's own stale window (or absent/never landed). The windows are
      // the hooks' exported constants, so this gate cannot drift from the
      // `staleTime` it mirrors.
      const secondaryStale = (queryKey: readonly unknown[], staleMs: number): boolean => {
        const state = queryClient.getQueryState(queryKey);
        return (
          state === undefined ||
          state.dataUpdatedAt === 0 ||
          Date.now() - state.dataUpdatedAt > staleMs
        );
      };
      const countsKey = queryKeys.guardrailAssignmentCounts(tier, epochNow);
      const workspacesKey = ['workspaces', tier ?? 'none', epochNow] as const;
      const keysAccessorKey = ['keys', 'list-all', tier ?? 'none', epochNow] as const;
      const membersAccessorKey = ['organization', 'members-all', tier ?? 'none', epochNow] as const;
      // Retained assignment failures force their own re-read (#9): the stale
      // gate below would otherwise skip a fresh (<5min) assignment cache —
      // the common case for an error the user just saw — while the success
      // path cleared the error anyway, deleting the only signal that an
      // assign/unassign may have ambiguously committed. Each retried slot
      // records its pre-refresh clock; the success path clears only slots
      // whose re-read actually landed (status success on an advanced
      // clock), never unconditionally.
      const retriedAssignments = new Map<
        string,
        { queryKey: readonly unknown[]; beforeUpdatedAt: number }
      >();
      const assignmentTask = (assignmentKey: readonly unknown[], slotKey: string) => {
        if (hasOwnId(assignmentErrors, slotKey)) {
          retriedAssignments.set(slotKey, {
            queryKey: assignmentKey,
            beforeUpdatedAt: queryClient.getQueryState(assignmentKey)?.dataUpdatedAt ?? 0,
          });
        }
        return queryClient.refetchQueries({ queryKey: assignmentKey });
      };
      const tasks: Promise<unknown>[] = [
        trackedGuardrailsRefetch,
        ...(secondaryStale(countsKey, GUARDRAIL_COUNTS_STALE_TIME)
          ? [
              queryClient.refetchQueries({
                queryKey: countsKey,
                exact: true,
              }),
            ]
          : []),
        ...(secondaryStale(workspacesKey, WORKSPACES_STALE_TIME)
          ? [
              queryClient.refetchQueries({
                queryKey: workspacesKey,
                exact: true,
              }),
            ]
          : []),
        // The keys roster refetches only while an expanded card's keys
        // picker is open (#16/#12): its read is picker-gated (the fetch-all
        // walk must not run on a mere expand, or for a collapsed card's
        // retained picker), and a manual refetch on a disabled query
        // executes the walk regardless — every pull-refresh with any card
        // expanded used to pay for account-wide key data nobody was
        // looking at.
        ...(anyExpandedKeysPickerOpen && secondaryStale(keysAccessorKey, ALL_API_KEYS_STALE_TIME)
          ? [refetchKeysRoster()]
          : []),
        ...(anyExpanded
          ? [
              ...(secondaryStale(membersAccessorKey, ALL_ORGANIZATION_MEMBERS_STALE_TIME)
                ? [refetchMembersRoster()]
                : []),
              // Both assignment keys per expanded card (#18): the members key
              // terminates in its own `'members'` segment after the epoch, so
              // the assignments prefix no longer reaches it. Each pair is
              // stale-gated on its own clock (#10) — one card's fresh read
              // must not re-walk because a sibling's is old.
              ...[...expandedIds].flatMap((id) => {
                const assignmentsKey = queryKeys.guardrailAssignments(tier, id, epochNow);
                const memberAssignmentsKey = guardrailMemberAssignmentsKey(tier, id, epochNow);
                return [
                  ...(secondaryStale(assignmentsKey, GUARDRAIL_ASSIGNMENTS_STALE_TIME) ||
                  hasOwnId(assignmentErrors, `${id}:keys`)
                    ? [assignmentTask(assignmentsKey, `${id}:keys`)]
                    : []),
                  ...(secondaryStale(memberAssignmentsKey, GUARDRAIL_ASSIGNMENTS_STALE_TIME) ||
                  hasOwnId(assignmentErrors, `${id}:members`)
                    ? [assignmentTask(memberAssignmentsKey, `${id}:members`)]
                    : []),
                ];
              }),
            ]
          : []),
        // Retained failures on collapsed cards force their re-read too: the
        // expanded-only tasks above never reach them, and their errors must
        // survive a refresh that did not re-read them.
        ...Object.keys(assignmentErrors).flatMap((slotKey) => {
          const kind = slotKey.endsWith(':members')
            ? 'members'
            : slotKey.endsWith(':keys')
              ? 'keys'
              : null;
          if (kind === null) return [];
          const id = slotKey.slice(0, slotKey.length - kind.length - 1);
          if (expandedIds.has(id)) return [];
          const assignmentKey =
            kind === 'keys'
              ? queryKeys.guardrailAssignments(tier, id, epochNow)
              : guardrailMemberAssignmentsKey(tier, id, epochNow);
          return [assignmentTask(assignmentKey, slotKey)];
        }),
      ];
      await settleOrPaused(queryClient, tasks);
      const landed = queryClient
        .getQueryCache()
        .find({ queryKey: queryKeys.guardrails(tier, epochAtStart), exact: true });
      const cacheAdvanced = landed !== undefined && landed.state.dataUpdatedAt > updatedAtAtStart;
      const succeeded =
        refetchSucceeded &&
        refetchDataUpdatedAt !== null &&
        refetchDataUpdatedAt > updatedAtAtStart &&
        cacheAdvanced &&
        useCredentialStore.getState().epoch === epochAtStart;
      if (succeeded) {
        // The refreshed first page is now sole authority: drop the extra
        // pages and the pagination bookkeeping they carried. A second
        // generation bump (#10, the BYOK pattern) invalidates any Load-more
        // page that captured the generation after the start-of-refresh
        // bump, so a late landing cannot append onto the page-1-only list.
        // The merge deduped by id throughout the flight, so nothing the
        // user saw flickered.
        paginationGenerationRef.current += 1;
        setExtraGuardrails([]);
        setFetchedTotal(null);
        setLoadMoreExhausted(false);
        setLoadMoreError(null);
        setLoadMoreStalled(false);
        // Clear only the assignment failures this refresh actually re-read
        // and landed (#11/#9): a slot whose forced re-read failed, or that
        // was never retried, keeps its error — it is the user's only signal
        // that an assign/unassign may have ambiguously committed. Delete
        // errors are NOT cleared — a refresh does not retry a delete.
        setAssignmentErrors((current) => {
          const next: Record<string, ApiError> = Object.assign(Object.create(null), current);
          let cleared = false;
          for (const [slotKey, retried] of retriedAssignments) {
            if (!hasOwnId(current, slotKey)) continue;
            const state = queryClient.getQueryState(retried.queryKey);
            if (state?.status === 'success' && state.dataUpdatedAt > retried.beforeUpdatedAt) {
              delete next[slotKey];
              cleared = true;
            }
          }
          return cleared ? next : current;
        });
      }
      // On failure keep everything: extras were never cleared, so there
      // is no snapshot to restore and nothing to stomp.
    } catch {
      // Refetch failures surface on the queries themselves.
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [
    anyExpanded,
    anyExpandedKeysPickerOpen,
    expandedIds,
    queryClient,
    refetchGuardrails,
    refetchKeysRoster,
    refetchMembersRoster,
    query.dataUpdatedAt,
    query.error,
    tier,
    assignmentErrors,
    hasOwnId,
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
  // The rosters' own Retry-After deadlines, forwarded (expanded-only, like
  // the failure flags) so a section retry re-running a failed roster read
  // waits out the server-named window instead of earning a fresh 429.
  const rosterKeysRetryAfterUntil = rosterKeysQuery.error
    ? toApiError(rosterKeysQuery.error).retryAfterUntil || undefined
    : undefined;
  const rosterMembersRetryAfterUntil = rosterMembersQuery.error
    ? toApiError(rosterMembersQuery.error).retryAfterUntil || undefined
    : undefined;
  const rosterKeysIsFetching = rosterKeysQuery.isFetching;
  const rosterKeysFetchStatus = rosterKeysQuery.fetchStatus;
  const rosterMembersIsFetching = rosterMembersQuery.isFetching;
  const rosterMembersFetchStatus = rosterMembersQuery.fetchStatus;
  const keysAssignmentPendingAny = assignKeysPending || unassignKeysPending;
  const membersAssignmentPendingAny = assignMembersPending || unassignMembersPending;

  // Hardware back / web Escape closes the assignment picker (#13): the
  // picker is inline state in a FlatList cell with no Modal to route back
  // through, so without this the platform back dropped the keyboard and
  // then navigated away mid-pick. One screen-level handler (per-section
  // handlers in every expanded card would race) closes the last-opened
  // picker via the same reset its Cancel performs — the section's picking
  // effect returns focus to the Assign opener. While a remove
  // confirmation is open the handler stays inactive: the Sheet's Modal
  // keeps priority for back/Escape there.
  useEffect(() => {
    const anyConfirming = Object.values(pickerStates).some(
      (state) => state?.confirmingId !== null && state?.confirmingId !== undefined
    );
    if (anyConfirming) return;
    const openPickerKeys = pickerOpenOrderRef.current.filter((key) => {
      const kind = key.endsWith(':members') ? 'members' : key.endsWith(':keys') ? 'keys' : null;
      if (kind === null) return false;
      const id = key.slice(0, key.length - kind.length - 1);
      return expandedIds.has(id) && pickerStates[key]?.picking === true;
    });
    if (openPickerKeys.length === 0) return;
    const closeTopmostPicker = (): boolean => {
      const topKey = openPickerKeys[openPickerKeys.length - 1];
      if (topKey === undefined) return false;
      const isMembers = topKey.endsWith(':members');
      if (isMembers ? membersAssignmentPendingAny : keysAssignmentPendingAny) {
        announce('Please wait — still being sent');
        return true;
      }
      setPickerStates((current) => ({
        ...current,
        [topKey]: {
          ...(current[topKey] ?? DEFAULT_PICKER_STATE),
          picking: false,
          selected: [],
          search: '',
          visibleCount: PICKER_PAGE_SIZE,
        },
      }));
      return true;
    };
    const subscription = BackHandler.addEventListener('hardwareBackPress', closeTopmostPicker);
    const webWindow =
      Platform.OS === 'web' &&
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
        ? window
        : null;
    const onWebKeyDown = webWindow
      ? (event: KeyboardEvent) => {
          if (event.key === 'Escape') closeTopmostPicker();
        }
      : null;
    if (webWindow && onWebKeyDown) webWindow.addEventListener('keydown', onWebKeyDown);
    return () => {
      subscription.remove();
      if (webWindow && onWebKeyDown) webWindow.removeEventListener('keydown', onWebKeyDown);
    };
  }, [pickerStates, expandedIds, keysAssignmentPendingAny, membersAssignmentPendingAny]);
  const removeVariables = remove.variables;
  // The roster has landed (cached data kept after a failed refetch counts
  // as known, with the header's PartialNotice carrying that retry) (#22).
  const workspacesKnown = workspacesQuery.data !== undefined;

  // The guardrail the delete Sheet is deciding on (#0), with its retained
  // failure and workspace-default facts for the Sheet's copy. Placed here,
  // after the workspace derivations it reads; `guardrails` is the merged
  // list so Load-more rows decide on their current record.
  const pendingDeleteGuardrail = pendingDeleteId
    ? (guardrails.find((row) => row.id === pendingDeleteId) ?? null)
    : null;
  const pendingDeleteIsDefault =
    pendingDeleteGuardrail !== null &&
    workspacesKnown &&
    defaultGuardrailIds.has(pendingDeleteGuardrail.id);
  const pendingDeleteWorkspaceName = pendingDeleteGuardrail?.workspace_id
    ? (workspaceNameById.get(pendingDeleteGuardrail.workspace_id) ?? null)
    : null;
  const pendingDeleteError =
    pendingDeleteId && hasOwnId(deleteErrors, pendingDeleteId)
      ? (deleteErrors[pendingDeleteId] ?? null)
      : null;
  const pendingDeletePending =
    pendingDeleteId !== null && removeIsPending && removeVariables === pendingDeleteId;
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
          keysRosterRetryAfterUntil={expanded ? rosterKeysRetryAfterUntil : undefined}
          membersRosterRetryAfterUntil={expanded ? rosterMembersRetryAfterUntil : undefined}
          keysRosterBusy={expanded ? rosterKeysIsFetching : false}
          keysRosterPaused={expanded ? rosterKeysFetchStatus === 'paused' : false}
          membersRosterBusy={expanded ? rosterMembersIsFetching : false}
          membersRosterPaused={expanded ? rosterMembersFetchStatus === 'paused' : false}
          keysAssignmentPending={keysAssignmentPendingAny}
          membersAssignmentPending={membersAssignmentPendingAny}
          keysAssignmentError={
            expanded && hasOwnId(assignmentErrors, `${item.id}:keys`)
              ? (assignmentErrors[`${item.id}:keys`] ?? null)
              : null
          }
          membersAssignmentError={
            expanded && hasOwnId(assignmentErrors, `${item.id}:members`)
              ? (assignmentErrors[`${item.id}:members`] ?? null)
              : null
          }
          deleteBusy={removeIsPending}
          deletePending={removeIsPending && removeVariables === item.id}
          memberNameById={expanded ? sharedMemberNameById : undefined}
          keyNameByHash={expanded ? sharedKeyNameByHash : undefined}
          keyBaseCandidates={expanded ? sharedKeyBaseCandidates : undefined}
          memberBaseCandidates={expanded ? sharedMemberBaseCandidates : undefined}
          keysPickerState={pickerStates[`${item.id}:keys`] ?? DEFAULT_PICKER_STATE}
          membersPickerState={pickerStates[`${item.id}:members`] ?? DEFAULT_PICKER_STATE}
          onEdit={handleEdit}
          onRegisterEditInvoker={registerEditInvoker}
          onRegisterDeleteInvoker={registerDeleteInvoker}
          onToggleExpanded={toggleExpanded}
          onRetryKeysRoster={retryKeysRoster}
          onRetryMembersRoster={retryMembersRoster}
          onRequestDeleteConfirm={requestDeleteConfirm}
          onPickerStateChange={updatePickerState}
          onAssignKeys={handleAssignKeys}
          onRemoveKeys={handleRemoveKeys}
          onAssignMembers={handleAssignMembers}
          onRemoveMembers={handleRemoveMembers}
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
      rosterKeysRetryAfterUntil,
      rosterMembersRetryAfterUntil,
      rosterKeysIsFetching,
      rosterKeysFetchStatus,
      rosterMembersIsFetching,
      rosterMembersFetchStatus,
      keysAssignmentPendingAny,
      membersAssignmentPendingAny,
      assignmentErrors,
      hasOwnId,
      pickerStates,
      sharedMemberNameById,
      sharedKeyNameByHash,
      sharedKeyBaseCandidates,
      sharedMemberBaseCandidates,
      removeIsPending,
      removeVariables,
      handleEdit,
      registerEditInvoker,
      registerDeleteInvoker,
      toggleExpanded,
      retryKeysRoster,
      retryMembersRoster,
      requestDeleteConfirm,
      updatePickerState,
      handleAssignKeys,
      handleRemoveKeys,
      handleAssignMembers,
      handleRemoveMembers,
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
            : `${guardrails.length} shown`,
    // With no server total the loaded rows are a shown subset, not the
    // account total: the qualified segments and the list heading say so
    // instead of asserting completeness (no Load more is offered either —
    // neither headline fetch sends a limit, so no page-full signal exists).
    zdrCount > 0
      ? `${zdrCount} with ZDR on for at least one provider${pageShortfall > 0 || total === null ? ' of those shown' : ''}`
      : null,
    cappedCount > 0
      ? `${cappedCount} capped${pageShortfall > 0 || total === null ? ' of those shown' : ''}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  // Stable primitives + refetches for the memoized list header/footer
  // below. Depending on the whole query objects would rebuild the header
  // element on every render (their identities are fresh proxies); the
  // header/footer are FlatList slots, so a recreated element re-renders
  // the list chrome even when every card bails out. (`refetchGuardrails`
  // is lifted with the other refetches above, beside its siblings.)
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
  // Retry-After wiring (#0/#13, the BYOK pattern): the headline wait
  // disables the Screen pull (web pill + the list's own control) and each
  // header PartialNotice's retry counts down its own read's wait. The
  // guardrails-refresh notice gets the wait WITHOUT `announceOnMount` —
  // the FreshnessNote error flip above it already announces that failure.
  const refreshDisabledUntil = queryError?.retryAfterUntil || undefined;
  const countsRetryAfterUntil = countsQuery.error
    ? toApiError(countsQuery.error).retryAfterUntil || undefined
    : undefined;
  const workspacesRetryAfterUntil = workspacesQuery.error
    ? toApiError(workspacesQuery.error).retryAfterUntil || undefined
    : undefined;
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
            onRetry={() => {
              if (countsRetryAfterUntil !== undefined && countsRetryAfterUntil > Date.now()) return;
              void refetchCounts();
            }}
            retryAccessibilityLabel="Retry assignment count"
            busy={countsIsFetching}
            paused={countsFetchStatus === 'paused'}
            disabledUntil={countsRetryAfterUntil}
            announceOnMount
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
            onRetry={() => {
              if (workspacesRetryAfterUntil !== undefined && workspacesRetryAfterUntil > Date.now())
                return;
              void refetchWorkspaces();
            }}
            retryAccessibilityLabel="Retry workspace names"
            busy={workspacesIsFetching}
            paused={workspacesFetchStatus === 'paused'}
            disabledUntil={workspacesRetryAfterUntil}
            announceOnMount
          />
        ) : null}

        <Text variant="callout" tone="secondary">
          Restricts which models, providers and regions a set of keys can reach, caps their spend,
          and can require zero data retention.
        </Text>

        {!canManage ? <ManagementGate capability="guardrails.manage" /> : null}

        {canManage && queryIsPending ? (
          offlinePending ? (
            <ErrorState
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={() => void refetchGuardrails()}
              busy={queryIsFetching}
              paused={queryFetchStatus === 'paused'}
            />
          ) : (
            <GuardrailCardSkeletons count={2} />
          )
        ) : null}

        {canManage && queryIsError && queryHasData === false ? (
          <ErrorState
            error={queryError as ApiError}
            onRetry={() => {
              // Direct-refetch retry gate (#13, the BYOK pattern):
              // ErrorState counts the wait down on its own button, but a
              // programmatic/voice-control activation must not bypass the
              // server-named window either.
              if (queryError && retryAfterRemainingMs(queryError) > 0) return;
              void refetchGuardrails();
            }}
            busy={queryIsFetching}
            paused={queryFetchStatus === 'paused'}
          />
        ) : null}

        {canManage && queryIsError && queryHasData ? (
          <PartialNotice
            failedCount={1}
            noun="refresh"
            onRetry={() => {
              if (queryError && retryAfterRemainingMs(queryError) > 0) return;
              void refetchGuardrails();
            }}
            retryAccessibilityLabel="Retry guardrails"
            busy={queryIsFetching}
            paused={queryFetchStatus === 'paused'}
            disabledUntil={queryError?.retryAfterUntil}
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
                ref={registerCreateInvoker}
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
            body={`OpenRouter pages this list, so ${pageShortfall} ${pageShortfall === 1 ? 'policy is' : 'policies are'} not listed here yet. They are enforced exactly as the ones shown. The counts above are of those shown — load more below to see the rest.`}
          />
        ) : null}
        {canManage && !queryIsPending && guardrailsCount > 0 ? (
          <SectionHeader
            title={pageShortfall > 0 || total === null ? 'Guardrails shown' : 'All guardrails'}
          />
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
      countsRetryAfterUntil,
      refetchCounts,
      workspacesFailed,
      workspacesFailedCached,
      workspacesIsFetching,
      workspacesFetchStatus,
      workspacesRetryAfterUntil,
      refetchWorkspaces,
      refetchGuardrails,
      offlinePending,
      queryIsPending,
      guardrailsCount,
      pageShortfall,
      total,
      openCreate,
      registerCreateInvoker,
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
                  {"Load more didn't return new guardrails — refresh to reconcile."}
                </Text>
              ) : null}
              <Button
                label="Load more guardrails"
                variant="secondary"
                block
                loading={loadingMore}
                disabled={loadingMore || refreshing}
                onPress={() => void loadMoreGuardrails()}
                accessibilityHint="Fetches the next page of guardrails from OpenRouter"
              />
              {loadMoreStalled ? (
                <Button
                  label="Refresh guardrails"
                  variant="secondary"
                  size="sm"
                  disabled={refreshing}
                  loading={refreshing}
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
      refreshing,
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
        // The shared descendant reader (#0/#13): `enabled` follows the
        // enclosing Screen's `refreshDisabledUntil` wait (retired by
        // Screen's own wake, never a stale parent boolean), and while
        // held the pull title names the wait instead of the data age.
        // The in-handler gate in `refresh()` stays the correctness layer
        // on iOS, where `enabled` is stripped.
        <ScreenRefreshControl
          refreshing={listRefreshing}
          onRefresh={() => void refresh()}
          title={mergedUpdatedAt > 0 ? formatLastUpdated(mergedUpdatedAt) : undefined}
        />
      ) : undefined,
    [canManage, listRefreshing, refresh, mergedUpdatedAt]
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
        refreshDisabledUntil={credentialError.retryAfterUntil}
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
        <Stack.Screen options={GUARDRAILS_SCREEN_OPTIONS} />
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
        <Stack.Screen options={GUARDRAILS_SCREEN_OPTIONS} />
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
      refreshDisabledUntil={refreshDisabledUntil}
      refreshing={refreshing || (query.isRefetching && !query.isPending)}
    >
      <Stack.Screen options={GUARDRAILS_SCREEN_OPTIONS} />
      {/* Pinned above the list, outside it (#1, the BYOK/Keys precedent): over
          a long list a Create CTA inside the list header scrolls away and can
          only be reached by scrolling back to the top. The title stays
          reachable here with it. */}
      <View testID="guardrails-pinned" style={[styles.pinned, { paddingTop: theme.spacing.sm }]}>
        <View style={{ gap: theme.spacing.xs }}>
          <Text
            ref={screenTitleRef}
            variant="title1"
            accessibilityRole="header"
            {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
          >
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
            ref={registerCreateInvoker}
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
        keyboardDismissMode={anyExpandedPickerOpen ? 'none' : 'on-drag'}
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
        contentContainerStyle={guardrailsListContentStyle}
        refreshControl={guardrailsRefreshControl}
        ListHeaderComponent={listHeader}
        ListHeaderComponentStyle={{ paddingBottom: theme.spacing.md }}
        ListFooterComponent={listFooter}
      />

      {/* Delete confirmation as a viewport-anchored Sheet (#0, the BYOK
          pattern): the inline card confirmation it replaces grew downward
          from the Delete trigger at the card's bottom — off-screen in the
          lower half of the viewport. Focus: the Sheet announces/focuses
          its header on open; on dismiss it returns focus to the pressed
          Delete trigger (Keep it, #13), falling back to the pinned screen
          title when the invoker card is gone (a successful delete). */}
      <Sheet
        visible={pendingDeleteGuardrail !== null}
        title={
          pendingDeleteGuardrail ? `Delete ${pendingDeleteGuardrail.name}?` : 'Delete guardrail'
        }
        onRequestClose={() => {
          if (pendingDeletePending || !pendingDeleteId) return;
          cancelDeleteConfirm(pendingDeleteId);
        }}
        onBlockedBack={() => announce('Please wait — still being sent')}
        testID="delete-guardrail-sheet"
        returnFocus={{
          ref: deleteReturnFocusRef,
          label: deleteInvokerLabel,
        }}
        onDismiss={() => {
          // Invoker return already ran (Sheet chains returnFocus first):
          // only fall back to the title when the invoker row is gone —
          // deleted (its registration pruned in `pruneDeleted`) or
          // unmounted meanwhile.
          const invokerId = deleteInvokerIdRef.current;
          if (!invokerId || !deleteInvokerNodesRef.current.get(invokerId)) {
            focusScreenTitle();
          }
        }}
        dismissible={!pendingDeletePending}
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="caption" tone="secondary">
            Any keys or members governed by this policy will stop being restricted by it
            immediately. There is no restore, and the restriction does not come back on its own.
            {pendingDeleteIsDefault
              ? ` This is the default guardrail for ${pendingDeleteWorkspaceName ?? 'a workspace'} — deleting it removes the default policy for that workspace.`
              : ''}
          </Text>
          {pendingDeleteError ? <ErrorState error={pendingDeleteError} compact /> : null}
          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Keep it"
              variant="secondary"
              block
              onPress={() => {
                if (pendingDeletePending || !pendingDeleteId) return;
                cancelDeleteConfirm(pendingDeleteId);
              }}
              disabled={pendingDeletePending}
            />
            <Button
              label="Delete permanently"
              variant="destructive"
              filledDanger
              block
              onPress={() => {
                if (!pendingDeleteId || pendingDeletePending) return;
                handleDelete(pendingDeleteId, () => {
                  if (pendingDeleteId) cancelDeleteConfirm(pendingDeleteId);
                });
              }}
              loading={pendingDeletePending}
              disabled={removeIsPending && !pendingDeletePending}
              accessibilityHint="Deletes this guardrail and stops it restricting any key or member"
            />
          </View>
        </View>
      </Sheet>

      <GuardrailSheet
        key={`create-${createOpenCount}`}
        visible={creating}
        returnFocusRef={createInvokerNodeRef}
        returnFocusLabel="Create guardrail"
        onDismiss={() => {
          // Invoker return already ran (Sheet chains returnFocus first):
          // only fall back to the title when no invoker node is registered
          // — both Create buttons unmounted (the empty-state one detached
          // without a header replacement), so the live ref is null.
          if (!createInvokerNodeRef.current) focusScreenTitle();
        }}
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
