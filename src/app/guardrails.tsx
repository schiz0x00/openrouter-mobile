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
 *      server-reported, never inferred from the keys list.
 *   3. **The read side and the write side do not match.** A guardrail's read
 *      record carries `id` and `created_at`, which no write body accepts, and
 *      the write body takes a `name` that the read record echoes back. The
 *      editor here is typed to the write body so it cannot grow a control the
 *      route rejects — the same rule the key editor follows.
 *
 * The whole screen is Management-key-only: `/guardrails` is account-admin
 * configuration, and a regular inference key gets a 403.
 */

import { Stack } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Switch, TextInput, View } from 'react-native';

import { Icon } from '../components/ui/Icon';
import { ManagementGate } from '../components/ManagementGate';
import {
  Button,
  Chip,
  EmptyState,
  ErrorState,
  ListRow,
  Notice,
  PartialNotice,
  PressableCard,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  SkeletonList,
  Surface,
  Text,
} from '../components/ui';
import {
  useApiKeys,
  useAssignKeys,
  useAssignMembers,
  useCreateGuardrail,
  useDeleteGuardrail,
  useGuardrailAssignments,
  useGuardrails,
  useOrganizationMembers,
  useUnassignKeys,
  useUnassignMembers,
  useUpdateGuardrail,
} from '../hooks/queries';
import type { ApiError } from '../lib/api/errors';
import type {
  ContentFilterBuiltinSlug,
  Guardrail,
  GuardrailDataRegion,
  KeyAssignment,
  MemberAssignment,
} from '../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../lib/format/dates';
import { formatCap, parseAmountInput } from '../lib/format/numbers';
import { useCan, useCredentialTier } from '../state/credential';
import type { CredentialTier } from '../lib/storage/vault';
import { haptics, useReduceMotion, useTheme } from '../theme/ThemeProvider';
import type { Theme } from '../theme/tokens';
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

function inputChrome(theme: Theme) {
  return {
    minHeight: 48,
    borderRadius: theme.radius.sm,
    borderWidth: theme.hairline,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSunken,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    color: theme.colors.text,
    fontSize: theme.type.body.fontSize,
  } as const;
}

/** A tri-state boolean. Absent is *not* false — it inherits the default. */
function triState(value: boolean | null | undefined): 'on' | 'off' | 'unset' {
  if (value === true) return 'on';
  if (value === false) return 'off';
  return 'unset';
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
} {
  if (list === null || list === undefined) {
    return {
      label: 'Default',
      tone: 'neutral',
      body: 'OpenRouter decides — this guardrail does not restrict this.',
    };
  }
  if (list.length === 0) {
    return {
      label: 'None',
      tone: 'danger',
      body: 'The list is empty, so nothing is permitted. This is not the same as leaving it unset.',
    };
  }
  return {
    label: `${list.length}`,
    tone: 'accent',
    body: 'Only the listed entries are permitted.',
  };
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

function keyLabel(assignment: KeyAssignment): string {
  return assignment.key_name?.trim() || assignment.key_label || assignment.key_hash;
}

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
  const reduceMotion = useReduceMotion();
  const tier = useCredentialTier();
  const create = useCreateGuardrail(tier);
  const update = useUpdateGuardrail(tier);
  const pending = create.isPending || update.isPending;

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
  // Seeded from the **per-provider** flags, not the deprecated master.
  //
  // `enforce_zdr` is copied into all five per-provider fields when the server
  // receives it, so it is stale the moment one provider diverges — and the
  // card above this form reads those five, not the master. Seeding the toggle
  // from the master meant the editor could show "Off" for a guardrail whose
  // chip says "Enforced for OpenAI", and "On" for one enforcing everywhere
  // after a provider was switched off individually. The switch now reflects
  // what the card says, and `enforce_zdr` is only ever *written*, never read.
  const [enforceZdr, setEnforceZdr] = useState(
    existing ? zdrProviders(existing).length === ZDR_PROVIDERS.length : false
  );
  // Latched when the toggle moves, and from then on always sent. A master
  // value with per-provider overrides already set behind it is a different
  // fact from one that was never touched, and `enforce_zdr` alone cannot
  // express that.
  const [zdrTouched, setZdrTouched] = useState(false);
  const [regions, setRegions] = useState<GuardrailDataRegion[]>(
    existing?.allowed_data_regions ?? []
  );

  // The form is seeded from `existing` as *initial* state rather than being
  // synced by an effect. The parent gives this component a `key` that changes
  // with the guardrail being edited, so opening a different one remounts it
  // with fresh state — no cascading render, and no window where the form shows
  // the previous guardrail's values.
  const [name, setName] = useState(existing?.name ?? '');

  const changeZdr = useCallback((next: boolean) => {
    setEnforceZdr(next);
    setZdrTouched(true);
  }, []);

  const parsedCap = useMemo(() => parseAmountInput(capText), [capText]);
  const nameError = name.trim().length === 0 ? 'A guardrail needs a name.' : null;
  const capError =
    capMode === 'capped' && (parsedCap === null || parsedCap <= 0)
      ? 'Enter a cap above $0, or choose No limit.'
      : null;
  const canSubmit = !nameError && !capError && !pending;

  const toggleRegion = useCallback((region: GuardrailDataRegion) => {
    setRegions((current) =>
      current.includes(region) ? current.filter((r) => r !== region) : [...current, region]
    );
  }, []);

  const submit = useCallback(() => {
    if (!canSubmit) return;
    const body = {
      description: description.trim() || null,
      // The two travel together because the route rejects a body that sets
      // only one with a 400 — and `null` for both is a *set* pair, not an
      // absent one, so it is what clears an existing cap. Omitting them
      // instead would leave the cap in place.
      limit_usd: capMode === 'capped' ? parsedCap : null,
      reset_interval: capMode === 'capped' ? RESET_TO_API[reset] : null,
      // `enforce_zdr` is deprecated on the wire: when present it is *copied
      // into* every per-provider field the request did not name. Sending it
      // unconditionally — as this form did — meant saving a guardrail to fix
      // its name overwrote every per-provider ZDR setting the account had
      // configured, and, because the same body is a create, it set all five
      // on a new guardrail too. Omitted entirely unless the user touched the
      // toggle, so an unrelated edit leaves the per-provider fields alone.
      ...(zdrTouched ? { enforce_zdr: enforceZdr } : {}),
      // An empty array means "no region at all", which is a lockdown, so the
      // unset state has to be sent as null rather than as [].
      allowed_data_regions: regions.length > 0 ? regions : null,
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
    enforceZdr,
    name,
    onClose,
    parsedCap,
    regions,
    reset,
    update,
    zdrTouched,
  ]);

  const error = (create.error ?? update.error) as ApiError | null;

  return (
    <SheetFrame
      visible={visible}
      title={existing ? 'Edit guardrail' : 'Create a guardrail'}
      subtitle={
        existing
          ? 'Changes apply to every key and member this guardrail governs'
          : 'Policy is enforced by OpenRouter, not by this app'
      }
      onClose={onClose}
      dismissible={!pending}
      animation={reduceMotion ? 'none' : 'slide'}
    >
      <Field label="Name">
        <TextInput
          value={name}
          onChangeText={setName}
          placeholder="e.g. Production"
          placeholderTextColor={theme.colors.textTertiary}
          autoCapitalize="words"
          autoCorrect={false}
          accessibilityLabel="Guardrail name"
          style={inputChrome(theme)}
        />
        {nameError ? (
          <Text variant="caption" tone="danger">
            {nameError}
          </Text>
        ) : null}
      </Field>

      <Field label="Description" hint="What this policy is for. Shown on the list.">
        <TextInput
          value={description}
          onChangeText={setDescription}
          placeholder="Optional"
          placeholderTextColor={theme.colors.textTertiary}
          autoCapitalize="sentences"
          style={inputChrome(theme)}
        />
      </Field>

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
              onPress={() => setCapMode(option.value)}
              style={styles.action}
            />
          ))}
        </View>
        {capMode === 'capped' ? (
          <>
            <View style={styles.moneyRow}>
              <Text variant="bodyStrong" tone="tertiary" accessibilityElementsHidden>
                $
              </Text>
              <TextInput
                value={capText}
                onChangeText={setCapText}
                placeholder="e.g. 100"
                placeholderTextColor={theme.colors.textTertiary}
                keyboardType="decimal-pad"
                inputMode="decimal"
                autoCorrect={false}
                accessibilityLabel="Guardrail cap in US dollars"
                style={[inputChrome(theme), styles.moneyInput]}
              />
            </View>
            <View style={styles.segments}>
              <Segmented
                options={RESET_OPTIONS}
                value={reset}
                onChange={setReset}
                accessibilityLabel="Cap reset period"
              />
            </View>
          </>
        ) : null}
      </Field>

      <ToggleRow
        label="Enforce zero data retention"
        value={enforceZdr}
        onChange={changeZdr}
        body="Sets zero-data-retention on every provider OpenRouter tracks, not just one. The per-provider settings this form reflects are the authority; turning this on sets all five at once, and turning it off clears all five. A request that cannot be served privately fails rather than quietly leaking."
      />

      <Field
        label="Data regions"
        hint="Leaving every region off means OpenRouter's default, which permits any region. Selecting a subset restricts where data may be processed."
      >
        <View style={styles.chipRow}>
          {REGION_OPTIONS.map((option) => {
            const active = regions.includes(option.value);
            return (
              <Pressable
                key={option.value}
                onPress={() => toggleRegion(option.value)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: active }}
                accessibilityLabel={option.label}
              >
                <Chip label={option.label} tone={active ? 'accent' : 'neutral'} />
              </Pressable>
            );
          })}
        </View>
        {regions.length === 0 ? (
          <Text variant="caption" tone="tertiary">
            No region selected — OpenRouter&apos;s default applies.
          </Text>
        ) : null}
      </Field>

      {error ? <ErrorState error={error} compact /> : null}

      <View style={styles.actionRow}>
        <Button
          label="Cancel"
          variant="ghost"
          onPress={onClose}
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
    </SheetFrame>
  );
}

/* ------------------------------------------------------ sheet primitives -- */

function SheetFrame({
  visible,
  title,
  subtitle,
  onClose,
  dismissible,
  animation,
  children,
}: {
  visible: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  dismissible: boolean;
  animation: 'none' | 'slide';
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <Modal
      visible={visible}
      transparent
      animationType={animation}
      statusBarTranslucent
      onRequestClose={dismissible ? onClose : () => {}}
    >
      <View style={styles.sheetRoot}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={dismissible ? onClose : undefined}
          accessibilityRole="button"
          accessibilityLabel="Close"
          disabled={!dismissible}
        />
        <View style={styles.sheetHost}>
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                borderTopLeftRadius: theme.radius.xl,
                borderTopRightRadius: theme.radius.xl,
                padding: theme.spacing.lg,
                gap: theme.spacing.lg,
              },
            ]}
          >
            <View style={styles.sheetHeader}>
              <View style={styles.sheetTitle}>
                <Text variant="headline">{title}</Text>
                {subtitle ? (
                  <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
                    {subtitle}
                  </Text>
                ) : null}
              </View>
            </View>
            <ScrollView
              style={styles.sheetBody}
              contentContainerStyle={{ gap: 18 }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {children}
            </ScrollView>
          </View>
        </View>
      </View>
    </Modal>
  );
}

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

function ToggleRow({
  label,
  value,
  onChange,
  body,
}: {
  label: string;
  value: boolean;
  onChange: (next: boolean) => void;
  body: string;
}) {
  const theme = useTheme();
  return (
    <View style={styles.toggleRow}>
      <View style={styles.toggleText}>
        <Text variant="bodyStrong">{label}</Text>
        <Text variant="caption" tone="tertiary" style={{ marginTop: 2 }}>
          {body}
        </Text>
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        accessibilityLabel={label}
        accessibilityHint={body}
        trackColor={{ false: theme.colors.track, true: theme.colors.accent }}
        thumbColor={theme.colors.surfaceElevated}
        ios_backgroundColor={theme.colors.track}
      />
    </View>
  );
}

/* --------------------------------------------------------- guardrail card -- */

function GuardrailCard({
  guardrail,
  tier,
  onEdit,
}: {
  guardrail: Guardrail;
  tier: CredentialTier | null;
  onEdit: () => void;
}) {
  const theme = useTheme();
  const assignments = useGuardrailAssignments(tier, guardrail.id);
  const assignKeys = useAssignKeys(tier);
  const unassignKeys = useUnassignKeys(tier);
  const assignMembers = useAssignMembers(tier);
  const unassignMembers = useUnassignMembers(tier);
  const remove = useDeleteGuardrail(tier);
  const keys = useApiKeys(tier);
  const members = useOrganizationMembers(tier);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const assignedKeys = assignments.keys.data?.data ?? [];
  const assignedMembers = assignments.members.data?.data ?? [];
  // The count is the server's. A guardrail that governs nothing must not read
  // as though it governs everything, so this is the *only* source — and a
  // half-read count is not a count. If either list failed to load, the sum is
  // "how many subjects we could read" rather than how many there are, so the
  // summary says the assignments are unknown instead of quietly understating
  // the reach of a policy.
  const assignmentsKnown = !assignments.keys.isError && !assignments.members.isError;
  const assignedCount =
    !assignmentsKnown ||
    (assignments.keys.data === undefined && assignments.members.data === undefined)
      ? null
      : (assignments.keys.data?.totalCount ?? 0) + (assignments.members.data?.totalCount ?? 0);

  const zdrOn = zdrProviders(guardrail);
  const models = listState(guardrail.allowed_models);
  const providers = listState(guardrail.allowed_providers);
  const regions = listState(guardrail.allowed_data_regions);
  const cap = formatCap(guardrail.limit_usd);
  const removeError = remove.error as ApiError | null;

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
    for (const member of members.data ?? []) {
      if (member.id) map.set(member.id, memberName(member));
    }
    return map;
  }, [members.data]);

  const handleRemove = useCallback(() => {
    remove.mutate(guardrail.id, {
      onSuccess: () => {
        setConfirmingDelete(false);
        void haptics.success();
      },
    });
  }, [guardrail.id, remove]);

  return (
    <Surface level="base" style={{ gap: theme.spacing.sm }}>
      <PressableCard
        onPress={onEdit}
        accessibilityLabel={`${guardrail.name}, ${guardrailSummary(guardrail, assignedCount)}`}
        accessibilityHint="Opens the editor for this guardrail's policy"
      >
        <ListRow
          title={guardrail.name}
          subtitle={guardrail.description ?? guardrailSummary(guardrail, assignedCount)}
          value={cap === 'No limit' ? 'Uncapped' : cap}
          valueTone={cap === 'No limit' ? 'tertiary' : 'primary'}
          trailing={
            zdrOn.length === ZDR_PROVIDERS.length ? (
              <Chip label="ZDR" tone="accent" />
            ) : zdrOn.length > 0 ? (
              <Chip label={`ZDR ×${zdrOn.length}`} tone="accent" />
            ) : undefined
          }
        />
      </PressableCard>

      {/* ------------------------------------------------------ policy -- */}
      <Surface
        level="sunken"
        padding={theme.spacing.md}
        style={{ marginHorizontal: theme.spacing.lg, gap: theme.spacing.md }}
      >
        <Text variant="overline" tone="tertiary">
          What this policy permits
        </Text>

        <PolicyLine
          label="Models"
          state={models}
          detail={guardrail.allowed_models ? guardrail.allowed_models.join(', ') : null}
          ignored={guardrail.ignored_models}
        />
        <PolicyLine
          label="Providers"
          state={providers}
          detail={guardrail.allowed_providers ? guardrail.allowed_providers.join(', ') : null}
          ignored={guardrail.ignored_providers}
        />
        <PolicyLine
          label="Data regions"
          state={regions}
          detail={guardrail.allowed_data_regions ? guardrail.allowed_data_regions.join(', ') : null}
        />

        <View style={styles.flagRow}>
          <Text variant="caption" tone="tertiary" style={styles.flagLabel}>
            Zero data retention
          </Text>
          <Chip
            label={
              zdrOn.length === ZDR_PROVIDERS.length
                ? 'Enforced everywhere'
                : zdrOn.length > 0
                  ? `Enforced for ${zdrOn.join(', ')}`
                  : 'Off'
            }
            tone={zdrOn.length > 0 ? 'success' : 'neutral'}
          />
        </View>

        <View style={styles.flagRow}>
          <Text variant="caption" tone="tertiary" style={styles.flagLabel}>
            BYOK spend in this cap
          </Text>
          <Text variant="captionStrong" tone="secondary">
            {triState(guardrail.include_byok_in_budgets) === 'on'
              ? 'Counted'
              : triState(guardrail.include_byok_in_budgets) === 'off'
                ? 'Not counted'
                : 'Not reported'}
          </Text>
        </View>
      </Surface>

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
                subtitle={known?.body ?? entry.label ?? undefined}
                value={filterActionLabel(guardrail, entry.slug)}
                valueTone={entry.action === 'block' ? 'danger' : 'secondary'}
                detail={entry.scan_scope ? entry.scan_scope.replace(/_/g, ' ') : undefined}
              />
            );
          })}
        </View>
      ) : null}

      {/* ----------------------------------------------- assignments -- */}
      <View style={{ paddingHorizontal: theme.spacing.lg }}>
        <Button
          label={expanded ? 'Hide what this governs' : 'Show what this governs'}
          variant="secondary"
          size="sm"
          onPress={() => setExpanded((v) => !v)}
          style={{ alignSelf: 'flex-start' }}
          accessibilityHint="Lists the keys and members this guardrail applies to"
        />
      </View>

      {expanded ? (
        <View style={{ gap: theme.spacing.md }}>
          <AssignmentSection
            title="Keys"
            pending={assignKeys.isPending || unassignKeys.isPending}
            error={(assignKeys.error ?? unassignKeys.error) as ApiError | null}
            isLoading={assignments.keys.isPending}
            loadFailed={
              assignments.keys.isError || keys.isError
                ? {
                    noun: 'key list',
                    onRetry: () => {
                      // Only what actually failed: refetching a list that
                      // answered would spend a request to learn nothing.
                      if (assignments.keys.isError) void assignments.keys.refetch();
                      if (keys.isError) void keys.refetch();
                    },
                  }
                : null
            }
            onAdd={(ids) => assignKeys.mutate({ guardrailId: guardrail.id, ids })}
            onRemove={(ids) => unassignKeys.mutate({ guardrailId: guardrail.id, ids })}
            candidates={(keys.data ?? [])
              .map((key) => ({
                id: key.hash,
                label: key.name?.trim() || key.label || key.hash || 'Unnamed key',
              }))
              .filter((key): key is { id: string; label: string } => Boolean(key.id))
              .filter((key) => !assignedKeys.some((a) => a.key_hash === key.id))}
            assigned={assignedKeys.map((a) => ({
              id: a.key_hash,
              label: keyLabel(a),
              detail: a.key_label ?? undefined,
            }))}
          />

          <AssignmentSection
            title="Members"
            pending={assignMembers.isPending || unassignMembers.isPending}
            error={(assignMembers.error ?? unassignMembers.error) as ApiError | null}
            isLoading={assignments.members.isPending}
            loadFailed={
              assignments.members.isError || members.isError
                ? {
                    noun: 'member list',
                    onRetry: () => {
                      if (assignments.members.isError) void assignments.members.refetch();
                      if (members.isError) void members.refetch();
                    },
                  }
                : null
            }
            addControl={
              members.data === undefined
                ? undefined
                : members.data.length === 0
                  ? 'none'
                  : undefined
            }
            onAdd={(ids) => assignMembers.mutate({ guardrailId: guardrail.id, ids })}
            onRemove={(ids) => unassignMembers.mutate({ guardrailId: guardrail.id, ids })}
            // The assignment routes key on `user_id`, and
            // `OrganizationMember.id` *is* that user id — the spec calls it
            // "User ID of the organization member" — so this roster is a
            // complete source of assignable ids. That is the join
            // `POST /workspaces/{id}/members/add` cannot make, because it
            // needs a `user_id` the roster does not expose under that name.
            candidates={(members.data ?? [])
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
            {removeError ? <ErrorState error={removeError} compact /> : null}
            <View style={styles.actionRow}>
              <Button
                label="Keep it"
                variant="secondary"
                onPress={() => setConfirmingDelete(false)}
                style={styles.action}
              />
              <Button
                label="Delete permanently"
                variant="destructive"
                onPress={handleRemove}
                loading={remove.isPending}
                style={styles.action}
                accessibilityHint="Deletes this guardrail and stops it restricting any key"
              />
            </View>
          </View>
        ) : (
          <Button
            label="Delete guardrail"
            variant="destructive"
            size="sm"
            onPress={() => setConfirmingDelete(true)}
            loading={remove.isPending}
            style={{ alignSelf: 'flex-start' }}
            accessibilityHint="Asks for confirmation before deleting this guardrail"
          />
        )}
      </View>
    </Surface>
  );
}

/**
 * One allow/deny line.
 *
 * The chip carries the *state* and the line below carries the meaning, because
 * a chip alone is the sort of thing people learn to read past. `ignored_*` is
 * rendered explicitly and separately: a deny-list and an allow-list are
 * opposites, and showing only the allow-list would hide the exclusions.
 */
function PolicyLine({
  label,
  state,
  detail,
  ignored,
}: {
  label: string;
  state: { label: string; tone: 'neutral' | 'accent' | 'danger'; body: string };
  detail: string | null;
  ignored?: string[] | null;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: 2 }}>
      <View style={styles.flagRow}>
        <Text variant="captionStrong" style={styles.flagLabel}>
          {label}
        </Text>
        <Chip label={state.label} tone={state.tone} />
      </View>
      <Text variant="micro" tone="tertiary">
        {detail && state.label !== 'Default' ? `${detail} · ` : ''}
        {state.body}
      </Text>
      {ignored && ignored.length > 0 ? (
        <Text variant="micro" tone="warning">
          Excluded: {ignored.join(', ')}
        </Text>
      ) : null}
      <View style={{ height: theme.hairline, backgroundColor: theme.colors.separator }} />
    </View>
  );
}

/**
 * Assign / unassign for one subject type.
 *
 * A guardrail with nothing assigned is inert, so this is offered inline rather
 * than hidden behind a separate screen: the count and the list that produces
 * it have to be visible together.
 */
function AssignmentSection({
  title,
  assigned,
  candidates,
  addControl,
  isLoading,
  pending,
  error,
  loadFailed,
  onAdd,
  onRemove,
}: {
  title: string;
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
   * and only one of them is true here.
   */
  loadFailed?: { noun: string; onRetry: () => void } | null;
  onAdd: (ids: string[]) => void;
  onRemove: (ids: string[]) => void;
}) {
  const theme = useTheme();
  const [picking, setPicking] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);

  const unassignOne = useCallback((id: string) => onRemove([id]), [onRemove]);
  const assignSelected = useCallback(() => {
    if (selected.length === 0) return;
    onAdd(selected);
    setSelected([]);
    setPicking(false);
  }, [onAdd, selected]);

  /**
   * The count chip is a claim about what this guardrail governs, and "0
   * assigned" is the strongest claim on the screen: it says the policy is
   * inert. Before the assignment read answers, and if it fails, the list behind
   * this number is empty for a reason that is *not* "there is none" — so the
   * chip reads as the read's state and leaves the count to the notice and the
   * rows below, which already distinguish the two cases.
   */
  const countChip = isLoading
    ? { label: 'Reading…', tone: 'neutral' as const }
    : loadFailed
      ? { label: 'Not read', tone: 'warning' as const }
      : {
          label: `${assigned.length} assigned`,
          tone: assigned.length > 0 ? ('accent' as const) : ('warning' as const),
        };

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
      ) : null}

      {assigned.length === 0 && !loadFailed && !isLoading ? (
        <Text variant="caption" tone="warning">
          Nothing assigned. This guardrail is not restricting anything.
        </Text>
      ) : null}

      {isLoading ? <SkeletonList rows={2} /> : null}

      {assigned.map((item) => (
        <ListRow
          key={item.id}
          title={item.label}
          subtitle={item.detail}
          trailing={
            <Button
              label="Remove"
              variant="ghost"
              size="sm"
              onPress={() => unassignOne(item.id)}
              disabled={pending}
              accessibilityHint={`Stops ${item.label} being governed by this guardrail`}
            />
          }
        />
      ))}

      {candidates.length > 0 ? (
        <View style={{ gap: theme.spacing.xs }}>
          {picking ? (
            <>
              {candidates.map((item) => {
                const on = selected.includes(item.id);
                return (
                  <Pressable
                    key={item.id}
                    onPress={() =>
                      setSelected((current) =>
                        on ? current.filter((x) => x !== item.id) : [...current, item.id]
                      )
                    }
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: on }}
                  >
                    <ListRow
                      title={item.label}
                      trailing={<Icon name={on ? 'check' : 'add'} size={16} />}
                    />
                  </Pressable>
                );
              })}
              <View style={styles.actionRow}>
                <Button
                  label="Cancel"
                  variant="ghost"
                  onPress={() => {
                    setPicking(false);
                    setSelected([]);
                  }}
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
              onPress={() => setPicking(true)}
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

      {error ? <ErrorState error={error} compact /> : null}
    </View>
  );
}

/* --------------------------------------------------------------- screen -- */

export default function GuardrailsScreen() {
  const theme = useTheme();
  const tier = useCredentialTier();
  const canManage = useCan('guardrails.manage');
  const query = useGuardrails(tier, canManage);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Guardrail | null>(null);

  const guardrails = useMemo(() => query.data?.data ?? [], [query.data]);
  const total = query.data?.totalCount ?? null;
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

  // Refreshes the policies listed below, which the header summarises.
  const summary = [
    query.isPending
      ? 'Loading guardrails…'
      : total !== null
        ? `${total} ${total === 1 ? 'guardrail' : 'guardrails'}`
        : `${guardrails.length} ${guardrails.length === 1 ? 'guardrail' : 'guardrails'}`,
    zdrCount > 0 ? `${zdrCount} enforcing ZDR` : null,
    cappedCount > 0 ? `${cappedCount} capped` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Screen
      testID="guardrails-screen"
      onRefresh={canManage ? () => void query.refetch() : undefined}
      refreshing={query.isRefetching && !query.isPending}
    >
      <Stack.Screen options={{ title: 'Guardrails' }} />

      <View style={{ gap: theme.spacing.xs }}>
        <Text variant="title1">Guardrails</Text>
        <Text variant="caption" tone="tertiary" tabular>
          {canManage ? summary : 'Management key required'}
        </Text>
        {canManage ? (
          <Text variant="caption" tone="tertiary">
            {formatLastUpdated(query.dataUpdatedAt)}
          </Text>
        ) : null}
      </View>

      <Text variant="callout" tone="secondary">
        A guardrail is the only surface in this API that can refuse a request rather than merely
        charge for it. OpenRouter enforces it; this app only reads and writes the policy.
      </Text>

      {!canManage ? <ManagementGate capability="guardrails.manage" /> : null}

      {canManage ? (
        <Button
          label="Create guardrail"
          block
          onPress={() => setCreating(true)}
          leading={<Icon name="add" size={18} />}
          accessibilityHint="Opens a form that creates a policy on OpenRouter"
        />
      ) : null}

      {canManage && query.isPending ? <SkeletonList rows={3} /> : null}

      {canManage && query.isError ? (
        <ErrorState error={query.error as ApiError} onRetry={() => void query.refetch()} />
      ) : null}

      {canManage && !query.isPending && !query.isError && guardrails.length === 0 ? (
        <EmptyState
          title="No guardrails"
          body="A guardrail restricts which models, providers and data regions a set of keys may use, and can cap their spend. Without one, every key on the account is limited only by its own spend cap."
          action={
            <Button
              label="Create guardrail"
              onPress={() => setCreating(true)}
              leading={<Icon name="add" size={16} />}
            />
          }
        />
      ) : null}

      {canManage && pageShortfall > 0 ? (
        <Notice
          tone="info"
          title={`Showing ${guardrails.length} of ${total} guardrails`}
          body={`OpenRouter pages this list and this screen reads one page per refresh, so ${pageShortfall} ${pageShortfall === 1 ? 'policy is' : 'policies are'} not listed here. They are enforced exactly as the ones shown — the list is a window on the account, not the whole of it. openrouter.ai pages through the rest.`}
        />
      ) : null}

      {canManage && !query.isPending && !query.isError && guardrails.length > 0 ? (
        <Section gap={theme.spacing.md}>
          <SectionHeader title="All guardrails" />
          {guardrails.map((guardrail) => (
            <GuardrailCard
              key={guardrail.id}
              guardrail={guardrail}
              tier={tier}
              onEdit={() => setEditing(guardrail)}
            />
          ))}
        </Section>
      ) : null}

      <GuardrailSheet
        key="create"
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
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  sheetHost: { maxHeight: '92%' },
  sheet: { borderWidth: 0.5, borderBottomWidth: 0 },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  sheetTitle: { flex: 1 },
  sheetBody: { maxHeight: '74%' },
  actionRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  action: { flexGrow: 1, flexShrink: 1, flexBasis: 120 },
  moneyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  moneyInput: { flex: 1, fontVariant: ['tabular-nums'] },
  segments: { flexDirection: 'row' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  toggleText: { flex: 1 },
  flagRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagLabel: { flex: 1 },
});
