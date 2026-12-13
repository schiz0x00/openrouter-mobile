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
import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  type ListRenderItem,
} from 'react-native';

import { Icon } from '../components/ui/Icon';
import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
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
  SkeletonList,
  Surface,
  Text,
  TextField,
  ToggleRow,
} from '../components/ui';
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
} from '../hooks/queries';
import { KEYS_URL } from '../lib/api/capabilities';
import { useIsOnline } from '../hooks/useTabWarm';
import { ApiError, toApiError } from '../lib/api/errors';
import { fetchGuardrails } from '../lib/api/openrouter';
import type {
  ApiKey,
  ContentFilterBuiltinSlug,
  Guardrail,
  GuardrailDataRegion,
  MemberAssignment,
  OrganizationMember,
} from '../lib/api/schemas';
import { formatTimestamp } from '../lib/format/dates';
import { formatCap, parseAmountInput } from '../lib/format/numbers';
import {
  useCan,
  useCredentialEpoch,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
} from '../state/credential';
import type { CredentialTier } from '../lib/storage/vault';
import { haptics, useTheme } from '../theme/ThemeProvider';
import { memberName } from './members';

/* --------------------------------------------------------------- vocab -- */

const CAP_MODES = [
  { value: 'unlimited' as const, label: 'No limit' },
  { value: 'capped' as const, label: 'Cap it' },
] as const;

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

function guardrailSummary(guardrail: Guardrail, assigned: number | null): string {
  const parts: string[] = [];
  const cap = formatCap(guardrail.limit_usd);
  parts.push(cap === 'No limit' ? 'No spend cap' : `${cap} cap`);
  const zdr = zdrProviders(guardrail);
  if (zdr.length === ZDR_PROVIDERS.length) parts.push('ZDR everywhere');
  else if (zdr.length > 0) parts.push(`ZDR for ${zdr.join(', ')}`);
  parts.push(
    assigned === null
      ? 'assignments unknown'
      : `${assigned} ${assigned === 1 ? 'subject' : 'subjects'}`
  );
  return parts.join(' · ');
}

/**
 * The `FlatList` key extractor, hoisted to module scope so the list never
 * receives a new extractor identity on re-render — a recreated extractor
 * makes `VirtualizedList` re-key its cells for nothing.
 */
const guardrailKeyExtractor = (guardrail: Guardrail): string => guardrail.id;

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
}: {
  visible: boolean;
  onClose: () => void;
  existing: Guardrail | null;
}) {
  const theme = useTheme();
  const tier = useCredentialTier();
  const create = useCreateGuardrail(tier);
  const update = useUpdateGuardrail(tier);
  const pending = create.isPending || update.isPending;

  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [capMode, setCapMode] = useState<'unlimited' | 'capped'>(
    existing?.limit_usd ? 'capped' : 'unlimited'
  );
  const [capText, setCapText] = useState(existing?.limit_usd ? String(existing.limit_usd) : '');
  const [reset, setReset] = useState<ResetChoice>(
    existing?.reset_interval === 'daily' ||
      existing?.reset_interval === 'weekly' ||
      existing?.reset_interval === 'monthly'
      ? existing.reset_interval
      : 'none'
  );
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

  // The form is seeded from `existing` as *initial* state rather than being
  // synced by an effect. The parent gives this component a `key` that changes
  // with the guardrail being edited (and, for create, with every open), so
  // opening a different guardrail — or creating a second one — remounts it
  // with fresh state: no cascading render, no stale fields or errors, and
  // no window where the form shows the previous guardrail's values.

  const changeName = useCallback((text: string) => {
    setName(text);
    setNameTouched(true);
  }, []);

  const changeCapText = useCallback((text: string) => {
    setCapText(text);
    setCapTouched(true);
  }, []);

  const changeCapMode = useCallback((mode: 'unlimited' | 'capped') => {
    setCapMode(mode);
    if (mode === 'capped') setCapTouched(true);
  }, []);

  const toggleZdrProvider = useCallback((provider: ZdrProvider, next: boolean) => {
    setZdrValues((current) => ({ ...current, [provider]: next }));
    setZdrTouched((current) => ({ ...current, [provider]: true }));
  }, []);

  // "Set all" only moves the local toggles; submit then sends the five
  // per-provider fields that changed — never the master shortcut.
  const setAllZdr = useCallback(() => {
    setZdrValues({ OpenAI: true, Anthropic: true, Google: true, xAI: true, Other: true });
    setZdrTouched({ OpenAI: true, Anthropic: true, Google: true, xAI: true, Other: true });
  }, []);

  const toggleByok = useCallback((next: boolean) => {
    setIncludeByok(next);
    setByokTouched(true);
  }, []);

  const parsedCap = useMemo(() => parseAmountInput(capText), [capText]);
  const rawNameError = name.trim().length === 0 ? 'A guardrail needs a name.' : null;
  const rawCapError =
    capMode === 'capped' && (parsedCap === null || parsedCap <= 0)
      ? 'Enter a cap above $0, or choose No limit.'
      : null;
  const nameError = nameTouched ? rawNameError : null;
  const capError = capTouched ? rawCapError : null;
  const canSubmit = !rawNameError && !rawCapError && !pending;

  const toggleRegion = useCallback((region: GuardrailDataRegion) => {
    setRegions((current) =>
      current.includes(region) ? current.filter((r) => r !== region) : [...current, region]
    );
  }, []);

  // Dirty = any field differs from its seed. Close attempts (scrim, X,
  // Android back, Cancel) route through `attemptClose`, which asks first
  // instead of silently dropping a half-typed edit.
  const regionsChanged =
    regions.length !== seedRegions.length ||
    regions.some((region) => !seedRegions.includes(region));
  const isDirty =
    name !== (existing?.name ?? '') ||
    description !== (existing?.description ?? '') ||
    capMode !== (existing?.limit_usd ? 'capped' : 'unlimited') ||
    capText !== (existing?.limit_usd ? String(existing.limit_usd) : '') ||
    reset !==
      (existing?.reset_interval === 'daily' ||
      existing?.reset_interval === 'weekly' ||
      existing?.reset_interval === 'monthly'
        ? existing.reset_interval
        : 'none') ||
    regionsChanged ||
    ZDR_PROVIDERS.some(
      (provider) => zdrTouched[provider] && zdrValues[provider] !== seedZdr[provider]
    ) ||
    (byokTouched && includeByok !== seedByok);

  const attemptClose = useCallback(() => {
    if (pending) return;
    if (isDirty && !confirmingDiscard) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }, [pending, isDirty, confirmingDiscard, onClose]);

  const submit = useCallback(() => {
    if (!canSubmit) return;
    const body = {
      description: description.trim() || null,
      // The two travel together because the route rejects a body that sets
      // only one with a 400 — and `null` for both is a *set* pair, not an
      // absent one, so it is what clears an existing cap. Omitting them
      // instead would leave the cap in place. The one omission: a capped
      // guardrail whose reset cadence this app does not know keeps its pair
      // untouched unless the user explicitly chose No limit (the deliberate
      // clear, which still sends the null pair).
      ...(unknownReset !== null && capMode === 'capped'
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
      // Sent only when touched, so a null (unset) reading stays unset rather
      // than being overwritten with the toggle's boolean default.
      ...(byokTouched ? { include_byok_in_budgets: includeByok } : {}),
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
        { id: existing.id, input: { name: name.trim(), ...body } },
        {
          onSuccess: () => {
            void haptics.success();
            onClose();
          },
        }
      );
    } else {
      create.mutate(
        { name: name.trim(), ...body },
        {
          onSuccess: () => {
            void haptics.success();
            onClose();
          },
        }
      );
    }
  }, [
    canSubmit,
    capMode,
    create,
    existing,
    description,
    includeByok,
    byokTouched,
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
  ]);

  const error = (create.error ?? update.error) as ApiError | null;
  const byokUnset = existing?.include_byok_in_budgets == null;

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
      dismissible={!pending}
    >
      <TextField
        label="Guardrail name"
        autoCapitalize="words"
        value={name}
        onChangeText={changeName}
        placeholder="e.g. Production"
        error={nameError}
      />

      <TextField
        label="Guardrail description"
        autoCapitalize="sentences"
        hint="What this policy is for. Shown on the list."
        value={description}
        onChangeText={setDescription}
        placeholder="Optional"
      />

      <Field
        label="Spend cap"
        hint="A guardrail cap is enforced by OpenRouter, not measured by this app. Leave it off to inherit the keys' own caps."
        error={capError}
      >
        <View style={styles.actionRow}>
          {CAP_MODES.map((option) => (
            <Button
              key={option.value}
              label={option.label}
              variant={capMode === option.value ? 'primary' : 'secondary'}
              selected={capMode === option.value}
              onPress={() => changeCapMode(option.value)}
              style={styles.action}
            />
          ))}
        </View>
        {capMode === 'capped' ? (
          <>
            <TextField
              accessibilityLabel="Guardrail cap in US dollars"
              value={capText}
              onChangeText={changeCapText}
              placeholder="e.g. 100"
              keyboardType="decimal-pad"
              editable={unknownReset === null}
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
                Reset period: {unknownReset}. This cadence was set on the account and cannot be
                changed here — saving other changes leaves the cap and its reset exactly as they
                are. Choose No limit above to clear the cap deliberately.
              </Text>
            ) : (
              <View style={styles.segments}>
                <Segmented
                  options={RESET_OPTIONS}
                  value={reset}
                  onChange={setReset}
                  accessibilityLabel="Cap reset period"
                />
              </View>
            )}
          </>
        ) : null}
      </Field>

      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="overline" tone="tertiary">
          ZDR where supported
        </Text>
        <Text variant="caption" tone="tertiary">
          Zero data retention is enforced per provider, and only where that provider supports it — a
          provider that cannot honour ZDR is not covered by these toggles.
        </Text>
        {ZDR_PROVIDERS.map((provider) => (
          <ToggleRow
            key={provider}
            testID={ZDR_TEST_ID[provider]}
            label={provider}
            value={zdrValues[provider]}
            onToggle={(next) => toggleZdrProvider(provider, next)}
            inset
          />
        ))}
        <Button
          label="Set all providers"
          variant="ghost"
          size="sm"
          onPress={setAllZdr}
          style={{ alignSelf: 'flex-start' }}
          accessibilityHint="Turns zero data retention on for every provider listed"
        />
      </View>

      <ToggleRow
        testID="include-byok-in-budgets"
        label="Count BYOK spend in this cap"
        detail={
          byokUnset ? 'Not set — the account default applies until you change this.' : undefined
        }
        value={includeByok}
        onToggle={toggleByok}
        inset
      />

      <Field
        label="Data regions"
        hint="Leaving every region off means OpenRouter's default, which permits any region. Selecting a subset restricts where data may be processed."
      >
        <View style={styles.chipRow}>
          {REGION_OPTIONS.map((option) => {
            const active = regions.includes(option.value);
            return (
              <Chip
                key={option.value}
                label={option.label}
                tone={active ? 'accent' : 'neutral'}
                selected={active}
                onPress={() => toggleRegion(option.value)}
              />
            );
          })}
        </View>
        {regions.length === 0 ? (
          <Text variant="caption" tone="tertiary">
            {Array.isArray(seedRawRegions) && seedRawRegions.length === 0
              ? 'No region permitted — nothing is permitted. This guardrail currently permits no data region at all; selecting one lifts that lockdown.'
              : 'No region selected — OpenRouter’s default applies.'}
          </Text>
        ) : null}
      </Field>

      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="overline" tone="tertiary">
          Read-only here
        </Text>
        {existing ? (
          <View style={{ gap: theme.spacing.xxs }}>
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
                  .map((entry) => `${entry.slug} (${entry.action})`)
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
        ) : null}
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

      {error ? <ErrorState error={error} compact /> : null}

      {confirmingDiscard ? (
        <View style={{ gap: theme.spacing.sm }}>
          <Text variant="bodyStrong" tone="danger">
            Discard changes?
          </Text>
          <Text variant="caption" tone="secondary">
            Your unsaved edits to this guardrail will be lost.
          </Text>
          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Keep editing"
              variant="secondary"
              block
              onPress={() => setConfirmingDiscard(false)}
              testID="keep-editing"
            />
            <Button
              label="Discard"
              variant="destructive"
              filledDanger
              block
              onPress={onClose}
              testID="discard-changes"
              accessibilityHint="Closes this form without saving any changes"
            />
          </View>
        </View>
      ) : null}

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
          disabled={!canSubmit}
          style={styles.action}
          leading={<Icon name="check" size={16} />}
          accessibilityHint="Writes the policy to OpenRouter"
        />
      </View>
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
  assignedCount,
  workspaceName,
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
   * Subjects this guardrail governs, from the screen's one bulk count.
   * `null` means not known yet (the bulk read has not answered, or failed
   * with nothing cached) — never a guessed zero.
   */
  assignedCount: number | null;
  /** The workspace this guardrail is scoped to, by name; null = unresolved. */
  workspaceName: string | null;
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
  const cap = formatCap(guardrail.limit_usd);
  const byokState = triState(guardrail.include_byok_in_budgets);

  const handleRemove = useCallback(() => {
    onDelete(guardrail.id, () => onCancelDeleteConfirm(guardrail.id));
  }, [guardrail.id, onDelete, onCancelDeleteConfirm]);

  const handleRequestDeleteConfirm = useCallback(() => {
    onRequestDeleteConfirm(guardrail.id);
  }, [guardrail.id, onRequestDeleteConfirm]);

  const handleToggleExpanded = useCallback(() => {
    onToggleExpanded(guardrail.id);
  }, [guardrail.id, onToggleExpanded]);

  const handleEdit = useCallback(() => {
    onEdit(guardrail);
  }, [guardrail, onEdit]);

  return (
    <Surface level="base" style={{ gap: theme.spacing.sm }}>
      <ListRow
        title={guardrail.name}
        subtitle={guardrail.description ?? guardrailSummary(guardrail, assignedCount)}
        value={cap === 'No limit' ? 'Uncapped' : cap}
        valueTone={cap === 'No limit' ? 'tertiary' : 'primary'}
        accessibilityLabel={`${guardrail.name}, ${guardrailSummary(guardrail, assignedCount)}${isDefault ? ', default guardrail for a workspace' : ''}`}
        trailing={
          isDefault ? (
            <View style={{ flexDirection: 'row', gap: theme.spacing.xs }}>
              <Chip label="Default" tone="neutral" />
            </View>
          ) : undefined
        }
      />

      <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.xxs }}>
        <Text variant="caption" tone="secondary">
          {workspaceName ?? (guardrail.workspace_id ? 'Unknown workspace' : 'Account-wide')}
        </Text>
        {guardrail.workspace_id ? (
          <Text variant="mono" tone="tertiary" selectable>
            {guardrail.workspace_id}
          </Text>
        ) : null}
      </View>

      {/* ------------------------------------------------------ policy -- */}
      <RowGroup style={{ marginHorizontal: theme.spacing.lg }}>
        <PolicyFactRow
          label="Models"
          state={models}
          detail={guardrail.allowed_models ? guardrail.allowed_models.join(', ') : null}
          ignored={guardrail.ignored_models}
        />
        <PolicyFactRow
          label="Providers"
          state={providers}
          detail={guardrail.allowed_providers ? guardrail.allowed_providers.join(', ') : null}
          ignored={guardrail.ignored_providers}
        />
        <PolicyFactRow
          label="Data regions"
          state={regions}
          detail={guardrail.allowed_data_regions ? guardrail.allowed_data_regions.join(', ') : null}
        />
        <ListRow
          title="Zero data retention"
          subtitle={zdrOn.length > 0 ? `Enforced for ${zdrOn.join(', ')}` : 'Not enforced'}
          value={zdrOn.length > 0 ? `${zdrOn.length} of ${ZDR_PROVIDERS.length}` : 'Off'}
          valueTone={zdrOn.length > 0 ? 'accent' : 'secondary'}
        />
        <ListRow
          title="BYOK spend in this cap"
          subtitle={byokState === 'unset' ? 'OpenRouter did not report this setting.' : undefined}
          value={
            byokState === 'on' ? 'Counted' : byokState === 'off' ? 'Not counted' : 'Not reported'
          }
          valueTone="secondary"
        />
      </RowGroup>

      {/* -------------------------------------------------- filters -- */}
      {guardrail.content_filter_builtins?.length ? (
        <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.xs }}>
          <SectionHeader title="Content filters" style={{ marginBottom: 0 }} />
          {guardrail.content_filter_builtins.map((entry) => {
            const known = BUILTIN_FILTERS.find((f) => f.slug === entry.slug);
            return (
              <ListRow
                key={entry.slug}
                title={known?.label ?? entry.slug}
                value={filterActionLabel(guardrail, entry.slug)}
                valueTone={entry.action === 'block' ? 'danger' : 'secondary'}
                detail={entry.scan_scope ? entry.scan_scope.replace(/_/g, ' ') : undefined}
              />
            );
          })}
        </View>
      ) : null}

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
          label="Edit"
          variant="secondary"
          size="sm"
          onPress={handleEdit}
          accessibilityHint="Opens the editor for this guardrail's policy"
        />
        <Button
          label={expanded ? 'Hide what this governs' : 'Show what this governs'}
          variant="secondary"
          size="sm"
          onPress={handleToggleExpanded}
          expanded={expanded}
          accessibilityHint={
            expanded
              ? 'Hides the keys and members this guardrail applies to'
              : 'Lists the keys and members this guardrail applies to'
          }
        />
      </View>

      {expanded ? (
        <GuardrailExpandedAssignments
          guardrailId={guardrail.id}
          guardrailName={guardrail.name}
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
      ) : null}

      {/* ---------------------------------------------------- danger -- */}
      <View style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.xs }}>
        <Text variant="micro" tone="tertiary">
          Created {formatTimestamp(guardrail.created_at)}
        </Text>
        {confirmingDelete ? (
          <View style={{ gap: theme.spacing.sm, marginTop: theme.spacing.sm }}>
            <Text variant="bodyStrong" tone="danger">
              Delete {guardrail.name}?
            </Text>
            <Text variant="caption" tone="secondary">
              Every key and member governed by this policy stops being restricted by it immediately.
              There is no restore, and the restriction does not come back on its own.
            </Text>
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
  const queryClient = useQueryClient();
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

  const assignedKeys = assignments.keys.data?.data ?? [];
  const assignedMembers = assignments.members.data?.data ?? [];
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
   * "who does this policy govern?" unanswerable on the screen that asks it. The
   * id stays as the fallback for a member the roster did not return.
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

  const invalidateCounts = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['guardrailAssignmentCounts'] });
  }, [queryClient]);

  return (
    <View style={{ gap: theme.spacing.md }}>
      <AssignmentSection
        title="Keys"
        pickerKey={`${guardrailId}:keys`}
        pickerState={keysPickerState}
        onPickerStateChange={onPickerStateChange}
        guardrailName={guardrailName}
        totalCount={keysTotalCount}
        pending={assignKeys.isPending || unassignKeys.isPending}
        error={(assignKeys.error ?? unassignKeys.error) as ApiError | null}
        isLoading={assignments.keys.isPending && !keysOfflinePending}
        offlinePending={keysOfflinePending}
        onOfflineRetry={() => {
          void assignments.keys.refetch();
          onRetryKeysRoster();
        }}
        loadFailed={
          assignments.keys.isError || keysRosterFailed
            ? {
                noun: 'key list',
                onRetry: () => {
                  // Only what actually failed: refetching a list that
                  // answered would spend a request to learn nothing.
                  if (assignments.keys.isError) void assignments.keys.refetch();
                  if (keysRosterFailed) onRetryKeysRoster();
                },
              }
            : null
        }
        onAdd={(ids, callbacks) =>
          assignKeys.mutate(
            { guardrailId, ids },
            {
              onSuccess: () => {
                invalidateCounts();
                callbacks?.onSuccess?.();
              },
              onError: () => callbacks?.onError?.(),
            }
          )
        }
        onRemove={(ids) =>
          unassignKeys.mutate({ guardrailId, ids }, { onSuccess: invalidateCounts })
        }
        candidates={keysList
          .map((key) => ({
            id: key.hash,
            label: key.name?.trim() || key.label || key.hash || 'Unnamed key',
          }))
          .filter((key): key is { id: string; label: string } => Boolean(key.id))
          .filter((key) => !assignedKeys.some((a) => a.key_hash === key.id))}
        assigned={assignedKeys.map((a) => ({
          id: a.key_hash,
          label: a.key_name?.trim() || a.key_label || keyNameByHash.get(a.key_hash) || a.key_hash,
          detail: a.key_label ?? undefined,
        }))}
      />

      <AssignmentSection
        title="Members"
        pickerKey={`${guardrailId}:members`}
        pickerState={membersPickerState}
        onPickerStateChange={onPickerStateChange}
        guardrailName={guardrailName}
        totalCount={membersTotalCount}
        pending={assignMembers.isPending || unassignMembers.isPending}
        error={(assignMembers.error ?? unassignMembers.error) as ApiError | null}
        isLoading={assignments.members.isPending && !membersOfflinePending}
        offlinePending={membersOfflinePending}
        onOfflineRetry={() => {
          void assignments.members.refetch();
          onRetryMembersRoster();
        }}
        loadFailed={
          assignments.members.isError || membersRosterFailed
            ? {
                noun: 'member list',
                onRetry: () => {
                  if (assignments.members.isError) void assignments.members.refetch();
                  if (membersRosterFailed) onRetryMembersRoster();
                },
              }
            : null
        }
        addControl={
          rosterMembers === undefined ? undefined : membersList.length === 0 ? 'none' : undefined
        }
        onAdd={(ids, callbacks) =>
          assignMembers.mutate(
            { guardrailId, ids },
            {
              onSuccess: () => {
                invalidateCounts();
                callbacks?.onSuccess?.();
              },
              onError: () => callbacks?.onError?.(),
            }
          )
        }
        onRemove={(ids) =>
          unassignMembers.mutate({ guardrailId, ids }, { onSuccess: invalidateCounts })
        }
        // The assignment routes key on `user_id`, and
        // `OrganizationMember.id` *is* that user id — the spec calls it
        // "User ID of the organization member" — so this roster is a
        // complete source of assignable ids. That is the join
        // `POST /workspaces/{id}/members/add` cannot make, because it
        // needs a `user_id` the roster does not expose under that name.
        candidates={membersList
          .map((member) => ({ id: member.id, label: memberName(member) }))
          .filter((member): member is { id: string; label: string } => Boolean(member.id))
          .filter((member) => !assignedMembers.some((a) => a.user_id === member.id))}
        assigned={assignedMembers.map((m: MemberAssignment) => ({
          id: m.user_id,
          label: memberNameById.get(m.user_id) ?? m.user_id,
          detail: m.assigned_by ? `assigned by ${m.assigned_by}` : undefined,
        }))}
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
  detail,
  ignored,
}: {
  label: string;
  state: { label: string; tone: 'neutral' | 'accent' | 'danger'; body: string; short: string };
  detail: string | null;
  ignored?: string[] | null;
}) {
  const base = detail && state.label !== 'Default' && state.label !== 'None' ? detail : state.short;
  const subtitle = ignored && ignored.length > 0 ? `${base} Excluded: ${ignored.join(', ')}` : base;
  return (
    <ListRow
      title={label}
      subtitle={subtitle}
      value={state.label === 'Default' ? undefined : state.label}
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
 * Assign / unassign for one subject type.
 *
 * A guardrail with nothing assigned is inert, so this is offered inline rather
 * than hidden behind a separate screen: the count and the list that produces
 * it have to be visible together.
 */
function AssignmentSection({
  title,
  pickerKey,
  pickerState,
  onPickerStateChange,
  guardrailName,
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
  /**
   * The server's total for this side, from the detail read — not the number
   * of rows on the fetched page. `null` means the server did not report one.
   */
  totalCount: number | null;
  assigned: { id: string; label: string; detail?: string }[];
  candidates: { id: string; label: string }[];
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
   * `[]` and the candidate list to nothing, so the section announced "Nothing
   * assigned. This guardrail is not restricting anything." about data it had
   * never read. "We could not read it" and "there is none" are opposite claims
   * and only one of them is true here. Cached data kept after a failed
   * refetch still counts as known — the chip shows its total and this notice
   * carries the retry.
   */
  loadFailed?: { noun: string; onRetry: () => void } | null;
  /** Paused-offline pending reads: chip/notice say so instead of "Reading…". */
  offlinePending?: boolean;
  onOfflineRetry?: () => void;
  onAdd: (ids: string[], callbacks?: { onSuccess?: () => void; onError?: () => void }) => void;
  onRemove: (ids: string[]) => void;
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
    if (selected.length === 0) return;
    // Close and clear only on success. A failed assign keeps the picker open
    // with the selection intact and the error rendered inside it — discarding
    // the picks before the request settled lost the user's work on exactly
    // the accounts (slow, flaky) where re-picking hurts most.
    onAdd(selected, {
      onSuccess: () => {
        setPickerState((previous) => ({
          ...previous,
          selected: [],
          search: '',
          visibleCount: PICKER_PAGE_SIZE,
          picking: false,
        }));
      },
    });
  }, [onAdd, selected, setPickerState]);

  const closePicker = useCallback(() => {
    setPickerState((previous) => ({
      ...previous,
      picking: false,
      selected: [],
      search: '',
      visibleCount: PICKER_PAGE_SIZE,
    }));
  }, [setPickerState]);

  const changeSearch = useCallback(
    (text: string) => {
      setPickerState((previous) => ({ ...previous, search: text, visibleCount: PICKER_PAGE_SIZE }));
    },
    [setPickerState]
  );

  const query = search.trim().toLowerCase();
  const filteredCandidates =
    query.length === 0
      ? candidates
      : candidates.filter((item) => item.label.toLowerCase().includes(query));
  const visibleCandidates = filteredCandidates.slice(0, visibleCount);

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
        <Text variant="overline" tone="tertiary" style={styles.flagLabel}>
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
          Nothing assigned. This guardrail is not restricting anything.
        </Text>
      ) : null}

      {isLoading && !offlinePending ? <SkeletonList rows={2} /> : null}

      {assigned.map((item) => (
        <View key={item.id} style={{ gap: theme.spacing.sm }}>
          <ListRow
            title={item.label}
            subtitle={item.detail}
            trailing={
              confirmingId === item.id ? undefined : (
                <Button
                  label="Remove"
                  accessibilityLabel={`Remove ${item.label}`}
                  variant="ghost"
                  size="sm"
                  onPress={() =>
                    setPickerState((previous) => ({ ...previous, confirmingId: item.id }))
                  }
                  disabled={pending}
                  testID={`unassign-${item.id}`}
                  accessibilityHint={`Stops ${item.label} being governed by this guardrail`}
                />
              )
            }
          />
          {confirmingId === item.id ? (
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="bodyStrong">Stop governing {item.label}?</Text>
              <Text variant="caption" tone="secondary">
                It will no longer be restricted by {guardrailName}.
              </Text>
              <View style={styles.actionRow}>
                <Button
                  label="Keep"
                  variant="secondary"
                  onPress={() =>
                    setPickerState((previous) => ({ ...previous, confirmingId: null }))
                  }
                  style={styles.action}
                  testID={`keep-${item.id}`}
                />
                <Button
                  label="Remove"
                  accessibilityLabel={`Remove ${item.label}`}
                  variant="destructive"
                  onPress={() => {
                    setPickerState((previous) => ({ ...previous, confirmingId: null }));
                    onRemove([item.id]);
                  }}
                  disabled={pending}
                  style={styles.action}
                  testID={`confirm-unassign-${item.id}`}
                  accessibilityHint={`Stops ${item.label} being governed by ${guardrailName}`}
                />
              </View>
            </View>
          ) : null}
        </View>
      ))}

      {candidates.length > 0 ? (
        <View style={{ gap: theme.spacing.xs }}>
          {picking ? (
            <>
              <TextField
                accessibilityLabel={`Search ${title.toLowerCase()}`}
                variant="search"
                value={search}
                onChangeText={changeSearch}
                onClear={() => changeSearch('')}
                placeholder={`Search by name`}
              />
              {filteredCandidates.length === 0 ? (
                <Text variant="caption" tone="tertiary">
                  No candidates match “{search.trim()}”.
                </Text>
              ) : null}
              {visibleCandidates.map((item) => {
                const on = selected.includes(item.id);
                return (
                  <Pressable
                    key={item.id}
                    onPress={() =>
                      setPickerState((previous) => ({
                        ...previous,
                        selected: on
                          ? previous.selected.filter((x) => x !== item.id)
                          : [...previous.selected, item.id],
                      }))
                    }
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: on }}
                    accessibilityLabel={item.label}
                    style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
                      pressed ? { backgroundColor: theme.colors.surfacePressed } : null,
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
                      title={item.label}
                      trailing={<Icon name={on ? 'check' : 'add'} size={16} />}
                    />
                  </Pressable>
                );
              })}
              {filteredCandidates.length > visibleCount ? (
                <Button
                  label={`Show more candidates (${filteredCandidates.length - visibleCount} more)`}
                  variant="ghost"
                  size="sm"
                  onPress={() =>
                    setPickerState((previous) => ({
                      ...previous,
                      visibleCount: previous.visibleCount + PICKER_PAGE_SIZE,
                    }))
                  }
                  style={{ alignSelf: 'flex-start' }}
                  accessibilityHint="Shows more candidates in this picker"
                />
              ) : null}
              {error ? <ErrorState error={error} compact /> : null}
              <View style={styles.actionRow}>
                <Button
                  label="Cancel"
                  variant="ghost"
                  onPress={closePicker}
                  style={styles.action}
                />
                <Button
                  label={`Assign ${selected.length || ''}`.trim()}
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
              onPress={() => setPickerState((previous) => ({ ...previous, picking: true }))}
              style={{ alignSelf: 'flex-start' }}
              accessibilityHint={`Chooses which ${title.toLowerCase()} this guardrail governs`}
            />
          )}
        </View>
      ) : addControl === 'none' ? (
        <Text variant="caption" tone="tertiary">
          {`The organization has no members, so there is nobody to assign. The routes accept these assignments; the roster this picker draws from is empty.`}
        </Text>
      ) : null}

      {error && !picking ? <ErrorState error={error} compact /> : null}
    </View>
  );
}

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
  const canManage = useCan('guardrails.manage');
  const queryClient = useQueryClient();
  const query = useGuardrails(tier, canManage);
  const online = useIsOnline();
  const offlinePending = isOfflinePending(query.isPending, query.fetchStatus, online);
  // One bulk read for every card's count, instead of two assignment
  // requests per card on mount. The per-guardrail detail lists live in the
  // cards, gated on expand.
  const countsQuery = useGuardrailAssignmentCounts(tier, canManage);
  // Workspace names + default-guardrail ids, for the scope line and the
  // Default chip. One deduped read for the whole screen.
  const workspacesQuery = useWorkspaces(tier, canManage);
  const [creating, setCreating] = useState(false);
  const [createOpenCount, setCreateOpenCount] = useState(0);
  const [editing, setEditing] = useState<Guardrail | null>(null);

  // Expanded cards are screen state (a Set of guardrail ids) so the rosters
  // below can be single screen-level reads, enabled only while at least one
  // card is expanded — collapsed, the screen still fires zero roster or
  // detail requests, exactly as the per-card reads did.
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const anyExpanded = expandedIds.size > 0;
  const rosterKeysQuery = useAllApiKeys(tier, canManage && anyExpanded);
  const rosterMembersQuery = useAllOrganizationMembers(tier, canManage && anyExpanded);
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
    setEditing(guardrail);
  }, []);

  // Delete confirmations are screen state, keyed by guardrail id, for the
  // same reason expandedIds is: the windowed list unmounts a card scrolled
  // beyond its window, and a card-local confirmation would reset to closed
  // on remount — a guard on a destructive action must not evaporate mid-pick.
  const [confirmingDeleteIds, setConfirmingDeleteIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const requestDeleteConfirm = useCallback((guardrailId: string) => {
    setConfirmingDeleteIds((current) => {
      if (current.has(guardrailId)) return current;
      const next = new Set(current);
      next.add(guardrailId);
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
  const [deleteErrors, setDeleteErrors] = useState<Readonly<Record<string, ApiError>>>({});
  const handleDelete = useCallback(
    (guardrailId: string, onDone: () => void) => {
      if (removeIsPending) return;
      setDeleteErrors((current) => {
        if (!(guardrailId in current)) return current;
        const next = { ...current };
        delete next[guardrailId];
        return next;
      });
      removeMutate(guardrailId, {
        onSuccess: () => {
          onDone();
          setPickerStates((current) => {
            const keysKey = `${guardrailId}:keys`;
            const membersKey = `${guardrailId}:members`;
            if (!(keysKey in current) && !(membersKey in current)) return current;
            const next = { ...current };
            delete next[keysKey];
            delete next[membersKey];
            return next;
          });
          void haptics.success();
        },
        onError: (error) => {
          setDeleteErrors((current) => ({
            ...current,
            [guardrailId]: toApiError(error),
          }));
        },
      });
    },
    [removeMutate, removeIsPending]
  );

  // Every open is a fresh sheet: the counter is part of the key, so the
  // second creation starts blank instead of pre-filled with the first —
  // fields and mutation errors alike (a remount resets both).
  const openCreate = useCallback(() => {
    setCreateOpenCount((count) => count + 1);
    setCreating(true);
  }, []);

  const [extraGuardrails, setExtraGuardrails] = useState<Guardrail[]>([]);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const guardrails = useMemo(() => {
    const page = query.data?.data ?? [];
    const seen = new Set(page.map((g) => g.id));
    return [...page, ...extraGuardrails.filter((g) => !seen.has(g.id))];
  }, [query.data, extraGuardrails]);
  const total =
    fetchedTotal !== null
      ? Math.max(fetchedTotal, query.data?.totalCount ?? 0)
      : (query.data?.totalCount ?? null);
  const loadMoreGuardrails = useCallback(async () => {
    if (loadingMore) return;
    const epochAtCall = useCredentialStore.getState().epoch;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await fetchGuardrails({ offset: guardrails.length, limit: 100 });
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const known = new Set(guardrails.map((g) => g.id));
      const fresh = page.data.filter((g) => !known.has(g.id));
      if (fresh.length === 0) setLoadMoreExhausted(true);
      else setExtraGuardrails((current) => [...current, ...fresh]);
    } catch (error) {
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      setLoadMoreError(toApiError(error));
    } finally {
      setLoadingMore(false);
    }
  }, [guardrails, loadingMore]);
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
  const cappedCount = guardrails.filter(
    (g) => g.limit_usd !== null && g.limit_usd !== undefined && g.limit_usd !== 0
  ).length;

  /**
   * Bulk counts by guardrail id. *Known* only once the bulk read has
   * answered (`data !== undefined` — the query settles both sides together,
   * and cached data kept after a failed refetch still counts as known,
   * with the PartialNotice below carrying the retry).
   */
  const countsByGuardrailId = countsQuery.data?.byGuardrailId;
  const assignedCountFor = useCallback(
    (guardrailId: string): number | null => {
      if (countsByGuardrailId === undefined) return null;
      const entry = countsByGuardrailId[guardrailId];
      return (entry?.keyCount ?? 0) + (entry?.memberCount ?? 0);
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
    setExtraGuardrails([]);
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
    setLoadMoreError(null);
    setRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['guardrails'] }),
        queryClient.invalidateQueries({ queryKey: ['guardrailAssignmentCounts'] }),
        queryClient.invalidateQueries({ queryKey: ['workspaces'] }),
        queryClient.invalidateQueries({ queryKey: ['keys'] }),
        queryClient.invalidateQueries({ queryKey: ['organization'] }),
      ]);
    } catch {
      // Invalidation failures surface on the queries themselves.
    } finally {
      setRefreshing(false);
    }
  }, [queryClient]);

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
  const renderGuardrailItem = useCallback<ListRenderItem<Guardrail>>(
    ({ item }) => {
      const expanded = expandedIds.has(item.id);
      return (
        <GuardrailCard
          guardrail={item}
          tier={tier}
          assignedCount={assignedCountFor(item.id)}
          workspaceName={
            item.workspace_id ? (workspaceNameById.get(item.workspace_id) ?? null) : null
          }
          isDefault={defaultGuardrailIds.has(item.id)}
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
      assignedCountFor,
      workspaceNameById,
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
        : total !== null
          ? `${total} ${total === 1 ? 'guardrail' : 'guardrails'}`
          : `${guardrails.length} ${guardrails.length === 1 ? 'guardrail' : 'guardrails'}`,
    zdrCount > 0 ? `${zdrCount} enforcing ZDR${pageShortfall > 0 ? ' of those shown' : ''}` : null,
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
  const queryIsPending = query.isPending;
  const queryIsError = query.isError;
  const queryHasData = query.data !== undefined;
  const queryDataUpdatedAt = query.dataUpdatedAt;
  const queryError = query.error as ApiError | null;
  const queryIsFetching = query.isFetching;
  const countsIsError = countsQuery.isError;
  const guardrailsCount = guardrails.length;
  const listRefreshing = refreshing || (query.isRefetching && !query.isPending);

  // Everything above the cards, in the order the old scroll screen rendered
  // it: summary, notices, create affordance, loading/error/empty states, the
  // paging notice and the section title. The cards themselves are the
  // FlatList's rows (see below).
  const listHeader = useMemo(
    () => (
      <View style={{ gap: theme.spacing.xl }}>
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" tone="tertiary" tabular>
            {canManage ? summary : 'Management key required'}
          </Text>
          {canManage ? (
            <FreshnessNote
              timestamp={queryDataUpdatedAt || null}
              suffix=""
              error={queryHasData && queryIsError ? (queryError as ApiError) : null}
            />
          ) : null}
        </View>

        {canManage && countsIsError ? (
          <PartialNotice
            failedCount={1}
            noun="assignment count"
            onRetry={() => void refetchCounts()}
          />
        ) : null}

        <Text variant="callout" tone="secondary">
          The one surface that can refuse a request instead of merely charging for it.
        </Text>

        {!canManage ? <ManagementGate capability="guardrails.manage" /> : null}

        {canManage &&
        !(!queryIsPending && guardrailsCount === 0 && !(queryIsError && queryHasData === false)) ? (
          <Button
            label="Create guardrail"
            block
            onPress={openCreate}
            leading={<Icon name="add" size={18} />}
            accessibilityHint="Opens a form that creates a policy on OpenRouter"
          />
        ) : null}

        {canManage && queryIsPending ? (
          offlinePending ? (
            <ErrorState
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={() => void refetchGuardrails()}
              busy={queryIsFetching}
            />
          ) : (
            <SkeletonList rows={3} />
          )
        ) : null}

        {canManage && queryIsError && queryHasData === false ? (
          <ErrorState
            error={queryError as ApiError}
            onRetry={() => void refetchGuardrails()}
            busy={queryIsFetching}
          />
        ) : null}

        {canManage && queryIsError && queryHasData ? (
          <PartialNotice failedCount={1} noun="refresh" onRetry={() => void refetchGuardrails()} />
        ) : null}

        {canManage &&
        !queryIsPending &&
        guardrailsCount === 0 &&
        !(queryIsError && queryHasData === false) ? (
          <EmptyState
            title="No guardrails"
            body="A guardrail restricts which models, providers and data regions a set of keys may use, and can cap their spend. Without one, every key on the account is limited only by its own spend cap."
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
          <SectionHeader title="All guardrails" />
        ) : null}
      </View>
    ),
    [
      canManage,
      summary,
      queryDataUpdatedAt,
      queryHasData,
      queryIsError,
      queryError,
      queryIsFetching,
      countsIsError,
      refetchCounts,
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
            <Button
              label="Load more guardrails"
              variant="secondary"
              block
              loading={loadingMore}
              disabled={loadingMore}
              onPress={() => void loadMoreGuardrails()}
              accessibilityHint="Fetches the next page of guardrails from OpenRouter"
            />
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
      loadingMore,
      loadMoreGuardrails,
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

  if (credentialPending) {
    return (
      <Screen testID="guardrails-screen">
        <Stack.Screen options={{ title: 'Guardrails' }} />
        <SkeletonList rows={3} />
      </Screen>
    );
  }
  if (credentialStatus === 'disconnected' || credentialStatus === 'invalid') {
    return (
      <Screen testID="guardrails-screen">
        <Stack.Screen options={{ title: 'Guardrails' }} />
        <NoKeyState
          headline={
            credentialStatus === 'invalid' ? 'That key was rejected' : 'No account connected'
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
      refreshing={refreshing || (query.isRefetching && !query.isPending)}
    >
      <Stack.Screen options={{ title: 'Guardrails' }} />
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
        onClose={() => setCreating(false)}
        existing={null}
      />
      <GuardrailSheet
        key={editing?.id ?? 'edit'}
        visible={editing !== null}
        onClose={() => setEditing(null)}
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
  actionRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  action: { flexGrow: 1, flexShrink: 1, flexBasis: 120 },
  segments: { flexDirection: 'row' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  flagRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagLabel: { flex: 1 },
});
