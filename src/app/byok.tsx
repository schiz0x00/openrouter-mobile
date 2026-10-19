/**
 * BYOK — bring-your-own-key provider credentials.
 *
 * This is the app's most security-sensitive form, because the value pasted
 * into it is somebody else's account credential: an OpenAI, Anthropic or
 * Google key, not an OpenRouter one. Three things follow, and they shape the
 * whole screen.
 *
 *   1. **There is no reveal step, and that is a feature, not a gap.** A BYOK
 *      key is encrypted at rest by OpenRouter and is *never* returned by any
 *      route — not on create, not on fetch, not on patch. The only identifier
 *      this screen will ever have for a credential is the masked `label` the
 *      API sends back. Contrast the account-key create sheet, which has a real
 *      reveal-once moment because `POST /keys` genuinely returns the secret
 *      once; inventing an equivalent here would be a lie about what the API
 *      does. The create sheet therefore warns that the key is write-only and
 *      unrecoverable, and stops there.
 *   2. **Unrestricted credentials are the dangerous default.** `allowed_models`,
 *      `allowed_api_key_hashes` and `allowed_user_ids` are allowlists, and a
 *      null on any of them is not "unknown" — it is *no restriction at all*.
 *      A credential with no allowlist can be used by any OpenRouter key, for
 *      any model, on any workspace it can reach. This screen says so, per row
 *      and in aggregate, in the same spirit as the uncapped-key warning.
 *   3. **BYOK spend is not OpenRouter spend.** Requests routed through these
 *      credentials are billed to the upstream provider, not to OpenRouter
 *      credit, and they are excluded from budgets and key limits unless
 *      `include_byok_in_limit` / `include_byok_in_budgets` opt in. Usage
 *      elsewhere in this app splits the two; this screen says which half it is
 *      about.
 *
 * Management-key-only, like every `/byok` route, so the screen is gated rather
 * than allowed to fail with a 403.
 */

import React, { useCallback, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { useQuery } from '@tanstack/react-query';

import { Icon } from '../components/ui/Icon';
import { ManagementGate } from '../components/ManagementGate';
import {
  Button,
  Chip,
  EmptyState,
  ErrorState,
  ListRow,
  Notice,
  Screen,
  Section,
  SectionHeader,
  Segmented,
  SkeletonList,
  Surface,
  Text,
} from '../components/ui';
import {
  useByokCredentials,
  useCreateByokCredential,
  useDeleteByokCredential,
  useUpdateByokCredential,
  useWorkspaces,
} from '../hooks/queries';
import { fetchProviders } from '../lib/api/openrouter';
import type { ApiError } from '../lib/api/errors';
import type { ByokCredential, Provider } from '../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../lib/format/dates';
import { useCan, useCredentialTier } from '../state/credential';
import { haptics, useReduceMotion, useTheme } from '../theme/ThemeProvider';
import type { Theme } from '../theme/tokens';

/**
 * BYOK credentials are managed in the web UI. Not in `capabilities.ts` because
 * that file is not this screen's to edit; the URL is documented by OpenRouter's
 * BYOK guide and the endpoint comment on `deleteByokCredential`.
 */
const BYOK_SETTINGS_URL = 'https://openrouter.ai/settings/integrations';

/* ------------------------------------------------------------- providers -- */

/**
 * `GET /api/v1/providers`, which is public and therefore takes no tier and no
 * credential epoch in its key — the same reasoning as `queryKeys.models()`.
 *
 * It has no binding in `hooks/queries.ts` because it had no screen, so the
 * query lives with the one screen that needs it. The provider catalogue
 * changes rarely, hence the day-long `staleTime`.
 */
function useProviders(enabled = true) {
  return useQuery<Provider[], ApiError>({
    queryKey: ['providers', 'public'],
    enabled,
    queryFn: ({ signal }) => fetchProviders(signal),
    staleTime: 60 * 60_000,
    gcTime: 24 * 60 * 60_000,
  });
}

/**
 * Slug → display name. The slug is the identifier; the name is decoration.
 * `enabled` is threaded through so a gated viewer does not fetch the public
 * catalogue for a screen they cannot use.
 */
function useProviderNames(enabled = true) {
  const providers = useProviders(enabled);
  return useMemo(() => {
    const map = new Map<string, string>();
    for (const provider of providers.data ?? [])
      map.set(provider.slug, provider.name ?? provider.slug);
    return map;
  }, [providers.data]);
}

/* --------------------------------------------------------------- helpers -- */

const DASH = '—';

function providerTitle(credential: ByokCredential, names: Map<string, string>): string {
  const slug = credential.provider;
  if (!slug) return 'Unknown provider';
  return names.get(slug) ?? slug;
}

/**
 * A credential's public name, falling back through the fields that can carry
 * one. The masked `label` is last because it is a snippet of the secret, not a
 * name the user chose.
 */
function displayName(credential: ByokCredential, names: Map<string, string>): string {
  return credential.name?.trim() || providerTitle(credential, names);
}

/**
 * `workspace_id: null` is a **global** credential — usable from every workspace
 * the account can reach. That is a real scope, not missing data, and it is the
 * widest blast radius on this screen, so it gets a word rather than a dash.
 */
function scopeLabel(
  credential: ByokCredential,
  workspaces: Map<string, string>
): { value: string; detail: string } {
  const id = credential.workspace_id;
  if (id == null) return { value: 'Global', detail: 'All workspaces' };
  return { value: workspaces.get(id) ?? 'Workspace', detail: id.slice(0, 8) };
}

/**
 * Ascending `sort_order`, because that is the order OpenRouter actually tries
 * credentials in: lowest first, with `is_fallback` credentials held back until
 * the non-fallback ones for the same provider are exhausted.
 *
 * A null `sort_order` sorts last rather than first. It is unavailable, not
 * "tried before everything", and a security screen that guesses at a call
 * order is worse than one that admits it does not know.
 */
function sortByOrder(credentials: ByokCredential[]): ByokCredential[] {
  return [...credentials].sort((a, b) => {
    const ao = a.sort_order ?? Number.POSITIVE_INFINITY;
    const bo = b.sort_order ?? Number.POSITIVE_INFINITY;
    if (ao !== bo) return ao - bo;
    // Deterministic tiebreak so two equally-unordered credentials do not swap
    // places between refreshes.
    return (a.provider ?? '').localeCompare(b.provider ?? '') || a.id.localeCompare(b.id);
  });
}

/**
 * The behavioural flags, as chips. Only flags that are actually `true` are
 * rendered: a `false` is the default, and a chip saying "Not fallback" on
 * every row would be noise that hides the one row that matters.
 */
function flagsFor(
  credential: ByokCredential
): { label: string; tone: 'info' | 'warning' | 'accent' | 'danger' | 'success' }[] {
  const flags: { label: string; tone: 'info' | 'warning' | 'accent' | 'danger' | 'success' }[] = [];
  if (credential.is_fallback === true) flags.push({ label: 'Fallback', tone: 'info' });
  if (credential.is_required === true) flags.push({ label: 'Required', tone: 'warning' });
  if (credential.is_byok_only === true) flags.push({ label: 'BYOK only', tone: 'accent' });
  if (credential.declared_zdr === true) flags.push({ label: 'ZDR declared', tone: 'success' });
  if (credential.disabled === true) flags.push({ label: 'Disabled', tone: 'danger' });
  return flags;
}

/**
 * The three allowlists. `null` is the documented "no restriction" sentinel, so
 * it is reported as unrestricted and never as a count of zero.
 */
function allowlistSize(value: string[] | null | undefined): number | null {
  return value == null ? null : value.length;
}

/**
 * A credential counts as restricted if *any* of the three allowlists is
 * present. An empty array is treated as present rather than absent: an empty
 * allowlist restricts too, and reading it as "no restriction" would understate
 * the blast radius — the exact failure this screen exists to prevent.
 */
function isRestricted(credential: ByokCredential): boolean {
  return [
    credential.allowed_models,
    credential.allowed_api_key_hashes,
    credential.allowed_user_ids,
  ].some((value) => value != null);
}

function allowlistCaption(credential: ByokCredential): string {
  if (!isRestricted(credential)) return 'No restrictions — usable by any key, on any model';
  const models = allowlistSize(credential.allowed_models);
  const keys = allowlistSize(credential.allowed_api_key_hashes);
  const users = allowlistSize(credential.allowed_user_ids);
  const part = (label: string, size: number | null) =>
    `${label}: ${size == null ? 'any' : `${size} allowed`}`;
  return [part('Models', models), part('OpenRouter keys', keys), part('Users', users)].join(' · ');
}

/* --------------------------------------------------------------- notice -- */

/* ------------------------------------------------------------ filter pill -- */

/**
 * A 44pt filter chip. `Chip` renders the right visual but is sized for a
 * static badge and cannot take a `hitSlop`, so a tappable one would fall short
 * of the touch minimum; this wraps the same idea at a real target size.
 */
function FilterPill({
  label,
  selected,
  onPress,
  accessibilityLabel,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
  accessibilityLabel: string;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        void haptics.selection();
        onPress();
      }}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      style={({ pressed }) => [
        styles.pill,
        {
          minHeight: 44,
          justifyContent: 'center',
          paddingHorizontal: theme.spacing.md,
          borderRadius: theme.radius.pill,
          borderWidth: theme.hairline,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.accentSubtle : theme.colors.surfaceSunken,
        },
        pressed ? { backgroundColor: theme.colors.surfacePressed } : null,
      ]}
    >
      <Text variant="caption" tone={selected ? 'accent' : 'secondary'} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

/* ----------------------------------------------------------- toggle row -- */

/**
 * A boolean behavioural flag, rendered as a switch-shaped control. The whole
 * 44pt row is the target rather than the pill alone, because these labels are
 * sentences and the sentence is the thing being read.
 */
function FlagToggle({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: boolean;
  onChange: (next: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        void haptics.selection();
        onChange(!value);
      }}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked: value }}
      style={({ pressed }) => [
        styles.toggleRow,
        {
          minHeight: 44,
          gap: theme.spacing.md,
          borderRadius: theme.radius.sm,
          backgroundColor: pressed ? theme.colors.surfacePressed : 'transparent',
        },
      ]}
    >
      <View style={styles.toggleText}>
        <Text variant="body">{label}</Text>
        <Text variant="caption" tone="tertiary">
          {hint}
        </Text>
      </View>
      <View
        style={[
          styles.switchTrack,
          {
            width: 46,
            height: 28,
            borderRadius: 14,
            backgroundColor: value ? theme.colors.accent : theme.colors.surfaceSunken,
            borderColor: value ? theme.colors.accent : theme.colors.border,
          },
        ]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <View
          style={[
            styles.switchThumb,
            {
              width: 22,
              height: 22,
              borderRadius: 11,
              backgroundColor: value ? theme.colors.onAccent : theme.colors.textTertiary,
              alignSelf: value ? 'flex-end' : 'flex-start',
            },
          ]}
        />
      </View>
    </Pressable>
  );
}

/* --------------------------------------------------------------- sheet -- */

function Sheet({
  visible,
  onRequestClose,
  dismissible = true,
  title,
  subtitle,
  children,
}: {
  visible: boolean;
  onRequestClose: () => void;
  dismissible?: boolean;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reduceMotion ? 'none' : 'slide'}
      statusBarTranslucent
      onRequestClose={dismissible ? onRequestClose : () => {}}
    >
      <View style={styles.sheetRoot}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.scrim }]}
          onPress={dismissible ? onRequestClose : undefined}
          accessibilityRole="button"
          accessibilityLabel="Close"
          accessibilityState={{ disabled: !dismissible }}
          disabled={!dismissible}
        />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.sheetHost}
        >
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
                borderTopLeftRadius: theme.radius.xl,
                borderTopRightRadius: theme.radius.xl,
                padding: theme.spacing.lg,
                gap: theme.spacing.md,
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
              <IconButtonClose onPress={onRequestClose} disabled={!dismissible} />
            </View>
            <ScrollView
              style={styles.sheetBody}
              contentContainerStyle={{ gap: theme.spacing.lg, paddingBottom: theme.spacing.md }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {children}
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

function IconButtonClose({ onPress, disabled }: { onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel="Close"
      accessibilityState={{ disabled: Boolean(disabled) }}
      style={({ pressed }) => [styles.closeButton, pressed ? { opacity: 0.6 } : null]}
    >
      <Icon name="close" size={18} />
    </Pressable>
  );
}

/* --------------------------------------------------------------- field -- */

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

/* ------------------------------------------------------- create sheet -- */

const SCOPE_OPTIONS = [
  { value: 'global', label: 'Global' },
  { value: 'workspace', label: 'Workspace' },
] as const;

type ScopeChoice = (typeof SCOPE_OPTIONS)[number]['value'];

interface CreateState {
  provider: string | null;
  name: string;
  secret: string;
  reveal: boolean;
  scope: ScopeChoice;
  workspaceId: string | null;
  isFallback: boolean;
  isRequired: boolean;
  isByokOnly: boolean;
}

const EMPTY_CREATE: CreateState = {
  provider: null,
  name: '',
  secret: '',
  reveal: false,
  scope: 'global',
  workspaceId: null,
  isFallback: false,
  isRequired: false,
  isByokOnly: false,
};

/**
 * The create flow, in two steps.
 *
 * Step 1 picks the provider from the real `GET /api/v1/providers` catalogue —
 * a free-text provider field would be a silent data-entry error, because a
 * wrong slug creates a credential that is never tried. Step 2 is the form.
 *
 * The warning in step 2 is deliberately *not* followed by a reveal step,
 * because there is nothing to reveal: `POST /byok` returns the credential with
 * a masked label and nothing else, forever. The key dies with the sheet.
 */
function CreateByokSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const theme = useTheme();
  const tier = useCredentialTier();
  const create = useCreateByokCredential(tier);
  const providers = useProviders(visible);
  const workspaces = useWorkspaces(tier, visible);

  const [step, setStep] = useState<'provider' | 'form'>('provider');
  const [search, setSearch] = useState('');
  const [form, setForm] = useState<CreateState>(EMPTY_CREATE);

  const providerNames = useProviderNames(visible);

  const filteredProviders = useMemo(() => {
    const list = providers.data ?? [];
    const needle = search.trim().toLowerCase();
    const sorted = [...list].sort((a, b) => (a.name ?? a.slug).localeCompare(b.name ?? b.slug));
    if (needle === '') return sorted;
    return sorted.filter(
      (provider) =>
        provider.slug.toLowerCase().includes(needle) ||
        (provider.name ?? '').toLowerCase().includes(needle)
    );
  }, [providers.data, search]);

  const reset = useCallback(() => {
    setStep('provider');
    setSearch('');
    setForm(EMPTY_CREATE);
    // The raw provider key lives in exactly two places: this component's state
    // and TanStack Query's `mutation.variables`. `POST /byok` is the one POST
    // in this app whose *request* rather than its response carries the secret,
    // so clearing the state alone would leave a copy of somebody else's
    // provider key sitting in a mutation record. `reset()` detaches the sheet
    // from that record, which is then unreferenced and collected on the query
    // client's GC window. Nothing here is ever written to storage or a log —
    // the sheet is the only place the plaintext key exists in this app.
    create.reset();
  }, [create]);

  const handleClose = useCallback(() => {
    // Same rule as the account-key sheet: a create in flight cannot be
    // abandoned, because the server-side credential would exist with nobody
    // holding a copy of its name in this app.
    if (create.isPending) return;
    reset();
    onClose();
  }, [create, onClose, reset]);

  const chooseProvider = useCallback((slug: string) => {
    setForm((current) => ({ ...current, provider: slug }));
    setStep('form');
  }, []);

  const backToProviders = useCallback(() => {
    setStep('provider');
  }, []);

  const setSecret = useCallback((secret: string) => {
    setForm((current) => ({ ...current, secret, reveal: false }));
  }, []);

  const trimmedSecret = form.secret.trim();
  const secretError =
    form.secret.length > 0 && trimmedSecret === '' ? 'A key cannot be only whitespace.' : null;
  const canSubmit = form.provider != null && trimmedSecret.length > 0 && !create.isPending;
  const needsWorkspace = form.scope === 'workspace' && form.workspaceId == null;
  const workspaceError = needsWorkspace
    ? 'Choose the workspace this credential is scoped to.'
    : null;

  const handleCreate = useCallback(() => {
    if (!canSubmit || !form.provider || needsWorkspace) return;
    create.mutate(
      {
        provider: form.provider,
        key: trimmedSecret,
        name: form.name.trim() || undefined,
        workspace_id: form.scope === 'workspace' ? (form.workspaceId ?? undefined) : undefined,
        is_fallback: form.isFallback,
        is_required: form.isRequired,
        is_byok_only: form.isByokOnly,
      },
      {
        onSuccess: () => {
          void haptics.success();
          reset();
          onClose();
        },
      }
    );
  }, [canSubmit, create, form, needsWorkspace, onClose, reset, trimmedSecret]);

  const createError = create.error ? (create.error as ApiError) : null;
  const selectedProvider = form.provider
    ? (providers.data ?? []).find((provider) => provider.slug === form.provider)
    : undefined;

  return (
    <Sheet
      visible={visible}
      onRequestClose={handleClose}
      dismissible={!create.isPending}
      title={step === 'provider' ? 'Choose a provider' : 'Add a provider credential'}
      subtitle={
        step === 'provider'
          ? 'The list comes from OpenRouter, not from typing'
          : 'OpenRouter, via this Management key'
      }
    >
      {step === 'provider' ? (
        <View style={{ gap: theme.spacing.md }}>
          <Field label="Search" hint="Matches provider names and slugs.">
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder="OpenAI, Anthropic, Google…"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              returnKeyType="search"
              accessibilityLabel="Search providers"
              style={inputChrome(theme)}
            />
          </Field>

          {providers.isPending ? <SkeletonList rows={5} /> : null}

          {providers.isError ? (
            <ErrorState
              error={providers.error as ApiError}
              onRetry={() => void providers.refetch()}
              compact
            />
          ) : null}

          {!providers.isPending && !providers.isError && filteredProviders.length === 0 ? (
            <EmptyState
              compact
              title="No matching provider"
              body="OpenRouter publishes a fixed list of supported providers. Clear the search to see all of them."
            />
          ) : null}

          {!providers.isPending && !providers.isError ? (
            <Surface level="sunken">
              {filteredProviders.map((provider, index) => (
                <ListRow
                  key={provider.slug}
                  title={provider.name ?? provider.slug}
                  subtitle={provider.slug}
                  value="Select"
                  valueTone="accent"
                  navigates
                  onPress={() => chooseProvider(provider.slug)}
                  accessibilityHint="Picks this provider and moves to the credential form"
                  style={
                    index === 0
                      ? undefined
                      : { borderTopWidth: theme.hairline, borderTopColor: theme.colors.border }
                  }
                />
              ))}
            </Surface>
          ) : null}
        </View>
      ) : (
        <View style={{ gap: theme.spacing.lg }}>
          <Notice
            tone="warning"
            title="This provider key is write-only"
            body="OpenRouter encrypts it at rest and never returns it again — not on this request, not on any later one. There is nothing to copy and nothing to reveal: this app can only ever show a masked snippet of the key. If you lose the key, delete the credential and add it again with a new one."
          />

          <Field label="Provider">
            <Pressable
              onPress={backToProviders}
              accessibilityRole="button"
              accessibilityLabel={`Provider ${selectedProvider?.name ?? form.provider}. Tap to change`}
              accessibilityHint="Returns to the provider list"
              style={({ pressed }) => [
                styles.providerButton,
                {
                  minHeight: 48,
                  borderRadius: theme.radius.sm,
                  borderWidth: theme.hairline,
                  borderColor: theme.colors.border,
                  backgroundColor: pressed
                    ? theme.colors.surfacePressed
                    : theme.colors.surfaceSunken,
                },
              ]}
            >
              <Text variant="body">
                {selectedProvider?.name ?? providerNames.get(form.provider ?? '') ?? form.provider}
              </Text>
              <Text variant="caption" tone="tertiary">
                {form.provider} · tap to change
              </Text>
            </Pressable>
          </Field>

          <Field
            label="Provider key"
            hint="Paste the key from the provider's own dashboard. This app does not store it."
            error={secretError}
          >
            <View style={styles.secretRow}>
              <TextInput
                value={form.secret}
                onChangeText={setSecret}
                editable={!create.isPending}
                secureTextEntry={!form.reveal}
                placeholder="The provider's API key"
                placeholderTextColor={theme.colors.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                importantForAutofill="no"
                spellCheck={false}
                // "none" rather than the absence of a value: RN falls back to
                // `textContentType`'s mapping when `autoComplete` is unset, and
                // offering to write a provider key into the iCloud Keychain is
                // the one copy-outside-the-app this app's copy denies exists.
                textContentType="none"
                accessibilityLabel="The provider's API key"
                accessibilityHint="Hidden. Activate the show or hide button to read it back before you submit."
                style={[
                  inputChrome(theme),
                  {
                    flex: 1,
                    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
                  },
                ]}
              />
              <Pressable
                onPress={() => setForm((current) => ({ ...current, reveal: !current.reveal }))}
                accessibilityRole="button"
                accessibilityLabel={form.reveal ? 'Hide the provider key' : 'Show the provider key'}
                style={({ pressed }) => [styles.closeButton, pressed ? { opacity: 0.6 } : null]}
              >
                <Icon name={form.reveal ? 'lock' : 'key'} size={18} />
              </Pressable>
            </View>
          </Field>

          <Field label="Name" hint="Optional. Helps you tell two keys for the same provider apart.">
            <TextInput
              value={form.name}
              onChangeText={(name) => setForm((current) => ({ ...current, name }))}
              placeholder="Work laptop, personal, CI…"
              placeholderTextColor={theme.colors.textTertiary}
              autoCapitalize="words"
              autoCorrect={false}
              returnKeyType="done"
              editable={!create.isPending}
              accessibilityLabel="Name for this credential"
              accessibilityHint="A short description of where this key is used"
              style={inputChrome(theme)}
            />
          </Field>

          <Field
            label="Workspace scope"
            hint={
              workspaces.data && workspaces.data.length > 0
                ? 'Global means every workspace on the account can use this key.'
                : 'This account has no workspaces, so a credential here is always global.'
            }
            error={workspaceError}
          >
            {workspaces.data && workspaces.data.length > 0 ? (
              <>
                <Segmented
                  options={SCOPE_OPTIONS}
                  value={form.scope}
                  onChange={(scope) =>
                    setForm((current) => ({ ...current, scope, workspaceId: null }))
                  }
                  accessibilityLabel="Workspace scope"
                />
                {form.scope === 'workspace' ? (
                  <Surface level="sunken" style={{ marginTop: theme.spacing.sm }}>
                    {(workspaces.data ?? []).map((workspace, index) => {
                      const selected = form.workspaceId === workspace.id;
                      return (
                        <ListRow
                          key={workspace.id}
                          title={workspace.name}
                          subtitle={workspace.slug ?? undefined}
                          value={selected ? 'Selected' : 'Select'}
                          valueTone={selected ? 'accent' : 'secondary'}
                          onPress={() =>
                            setForm((current) => ({ ...current, workspaceId: workspace.id }))
                          }
                          accessibilityHint="Scopes this credential to the selected workspace"
                          style={
                            index === 0
                              ? undefined
                              : {
                                  borderTopWidth: theme.hairline,
                                  borderTopColor: theme.colors.border,
                                }
                          }
                        />
                      );
                    })}
                  </Surface>
                ) : null}
              </>
            ) : null}
          </Field>

          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              Behaviour
            </Text>
            <FlagToggle
              label="Fallback"
              hint="Only tried after the other credentials for this provider are exhausted."
              value={form.isFallback}
              onChange={(isFallback) => setForm((current) => ({ ...current, isFallback }))}
            />
            <FlagToggle
              label="Required"
              hint="Requests must use this provider's key rather than fall back to OpenRouter credit."
              value={form.isRequired}
              onChange={(isRequired) => setForm((current) => ({ ...current, isRequired }))}
            />
            <FlagToggle
              label="BYOK only"
              hint="This provider serves only requests backed by your own key."
              value={form.isByokOnly}
              onChange={(isByokOnly) => setForm((current) => ({ ...current, isByokOnly }))}
            />
          </View>

          {createError ? <ErrorState error={createError} compact /> : null}

          <View style={styles.sheetActions}>
            <Button
              label="Cancel"
              variant="ghost"
              onPress={handleClose}
              style={styles.sheetButton}
            />
            <Button
              label="Add credential"
              onPress={handleCreate}
              loading={create.isPending}
              disabled={!canSubmit || needsWorkspace}
              style={[styles.sheetButton, styles.sheetButtonWide]}
              leading={<Icon name="add" size={16} />}
              accessibilityHint="Sends the provider key to OpenRouter. It cannot be read back afterwards."
            />
          </View>
        </View>
      )}
    </Sheet>
  );
}

/* ------------------------------------------------------------ row ---- */

function CredentialRow({
  credential,
  names,
  workspaces,
  onToggleDisabled,
  onDelete,
  busy,
}: {
  credential: ByokCredential;
  names: Map<string, string>;
  workspaces: Map<string, string>;
  onToggleDisabled: () => void;
  onDelete: () => void;
  busy: boolean;
}) {
  const theme = useTheme();
  const scope = scopeLabel(credential, workspaces);
  const flags = flagsFor(credential);
  const restricted = isRestricted(credential);
  const isDisabled = credential.disabled === true;
  const name = displayName(credential, names);
  const mask = credential.label;

  const a11y = [
    name,
    providerTitle(credential, names),
    mask ? `key ${mask}` : null,
    scope.value === 'Global' ? 'global, every workspace' : `scoped to ${scope.value}`,
    credential.sort_order == null
      ? 'try order not reported'
      : `try position ${credential.sort_order}`,
    ...flags.map((flag) => flag.label.toLowerCase()),
    restricted ? null : 'no restrictions',
    isDisabled ? 'disabled' : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <Surface level="base" style={{ opacity: isDisabled ? 0.72 : 1 }}>
      {/* The identity block is one accessibility node so it reads as a
          sentence; the action row below it stays outside, so VoiceOver still
          reaches both buttons as controls of their own. */}
      <View accessible accessibilityLabel={a11y}>
        <ListRow
          title={name}
          subtitle={
            mask
              ? `${providerTitle(credential, names)} · ${mask}`
              : `${providerTitle(credential, names)} · no masked snippet reported`
          }
          value={scope.value}
          detail={credential.sort_order == null ? DASH : `Order ${credential.sort_order}`}
          valueTone={isDisabled ? 'disabled' : 'primary'}
        />
        <View
          style={[
            styles.flagsRow,
            { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.sm },
          ]}
        >
          {flags.map((flag) => (
            <Chip key={flag.label} label={flag.label} tone={flag.tone} />
          ))}
          {restricted ? null : <Chip label="No restrictions" tone="warning" />}
        </View>
        <View style={[styles.restrictionRow, { paddingHorizontal: theme.spacing.lg }]}>
          <Text variant="micro" tone="tertiary">
            {allowlistCaption(credential)}
          </Text>
          {credential.allowed_models && credential.allowed_models.length > 0 ? (
            <Text variant="mono" tone="tertiary" numberOfLines={2} style={{ marginTop: 2 }}>
              {credential.allowed_models.join(', ')}
            </Text>
          ) : null}
          {credential.created_at ? (
            <Text variant="micro" tone="tertiary" style={{ marginTop: 2 }}>
              Added {formatTimestamp(credential.created_at)}
            </Text>
          ) : null}
        </View>
      </View>

      <View
        style={[
          styles.rowActions,
          { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md },
        ]}
      >
        <Button
          label={isDisabled ? 'Enable' : 'Disable'}
          variant="secondary"
          size="sm"
          onPress={onToggleDisabled}
          disabled={busy}
          accessibilityHint={
            isDisabled
              ? 'Lets OpenRouter use this credential again'
              : 'Stops OpenRouter using this credential without deleting it'
          }
        />
        <Button
          label="Delete"
          variant="destructive"
          size="sm"
          onPress={onDelete}
          disabled={busy}
          leading={<Icon name="delete" size={14} />}
          accessibilityHint="Opens a confirmation. Deletion wipes the key material and cannot be undone."
        />
      </View>
    </Surface>
  );
}

/* --------------------------------------------------------------- screen -- */

export default function ByokScreen() {
  const theme = useTheme();
  const tier = useCredentialTier();
  // `/api/v1/byok` is Management-key-only. `keys.manage` is the capability the
  // matrix currently exposes for the account-admin surface, and it is the same
  // credential class as this route; a dedicated `byok.manage` belongs in
  // `capabilities.ts`, which is not this screen's file to edit.
  const canManage = useCan('byok.manage');

  const query = useByokCredentials(tier, canManage);
  const workspacesQuery = useWorkspaces(tier, canManage);
  const update = useUpdateByokCredential(tier);
  const remove = useDeleteByokCredential(tier);

  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ByokCredential | null>(null);

  const providerNames = useProviderNames(canManage);
  const workspaceNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const workspace of workspacesQuery.data ?? []) map.set(workspace.id, workspace.name);
    return map;
  }, [workspacesQuery.data]);

  const all = useMemo(() => (query.data?.data ? sortByOrder(query.data.data) : []), [query.data]);

  // The filter offers only the providers the account actually has credentials
  // for. A filter over all ~60 catalogue providers would be a control that
  // hides nothing, which is worse than no control.
  const presentProviders = useMemo(() => {
    const slugs = new Set<string>();
    for (const credential of all) {
      if (credential.provider) slugs.add(credential.provider);
    }
    return [...slugs].sort((a, b) =>
      (providerNames.get(a) ?? a).localeCompare(providerNames.get(b) ?? b)
    );
  }, [all, providerNames]);

  const visible = useMemo(
    () => (filter ? all.filter((credential) => credential.provider === filter) : all),
    [all, filter]
  );

  const unrestrictedCount = useMemo(
    () => all.filter((credential) => !isRestricted(credential)).length,
    [all]
  );
  const disabledCount = useMemo(
    () => all.filter((credential) => credential.disabled === true).length,
    [all]
  );

  const handleToggleDisabled = useCallback(
    (credential: ByokCredential) => {
      update.mutate(
        { id: credential.id, input: { disabled: credential.disabled !== true } },
        { onSuccess: () => void haptics.success() }
      );
    },
    [update]
  );

  const handleConfirmDelete = useCallback(() => {
    if (!pendingDelete || remove.isPending) return;
    remove.mutate(pendingDelete.id, {
      onSuccess: () => {
        void haptics.success();
        setPendingDelete(null);
      },
    });
  }, [pendingDelete, remove]);

  /**
   * Opening the confirmation clears the previous attempt first.
   *
   * The mutation object outlives the sheet, so without this a failure from a
   * credential the user already gave up on reappeared above the *next* one's
   * confirmation — an error about a different row, read as this row's.
   */
  const confirmDelete = useCallback(
    (credential: ByokCredential) => {
      remove.reset();
      setPendingDelete(credential);
    },
    [remove]
  );

  if (!canManage) {
    return (
      <Screen testID="byok-screen">
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1">BYOK credentials</Text>
        </View>
        <Text variant="caption" tone="tertiary">
          Bring-your-own-key credentials are part of the account-admin surface, which only a
          Management key can reach.
        </Text>
        <ManagementGate capability="byok.manage" />
      </Screen>
    );
  }

  /**
   * The header count is the *page* the hook asked for, and `/byok` reports how
   * many credentials the account actually has. Printing the page as the total
   * ("12 credentials" for an account with 40) is a quiet understatement of the
   * same list the reader is about to scroll; when the two disagree the header
   * says so instead.
   */
  const totalCredentials = query.data?.totalCount ?? null;
  const headerSummary = [
    totalCredentials !== null && totalCredentials > all.length
      ? `${all.length} of ${totalCredentials} credentials`
      : `${all.length} ${all.length === 1 ? 'credential' : 'credentials'}`,
    presentProviders.length > 0
      ? `${presentProviders.length} ${presentProviders.length === 1 ? 'provider' : 'providers'}`
      : null,
    disabledCount > 0 ? `${disabledCount} disabled` : null,
    unrestrictedCount > 0 ? `${unrestrictedCount} unrestricted` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Screen
      testID="byok-screen"
      onRefresh={() => void query.refetch()}
      refreshing={query.isRefetching && !query.isPending}
    >
      <View style={{ gap: theme.spacing.xs }}>
        <Text variant="title1">BYOK credentials</Text>
        <Text variant="caption" tone="tertiary" tabular>
          {query.isPending ? 'Loading credentials…' : headerSummary}
        </Text>
        <Text variant="caption" tone="tertiary">
          {formatLastUpdated(query.dataUpdatedAt)}
        </Text>
      </View>

      <Notice
        tone="info"
        title="Your provider keys, held by OpenRouter"
        body="A BYOK credential is an upstream provider's own key — OpenAI, Anthropic, Google — that OpenRouter calls on your behalf. OpenRouter encrypts it at rest and never returns it through any route, so this app can only ever show a masked snippet of it. Requests served this way are billed to the provider, not to OpenRouter credit, and Usage shows that spend separately from your credit balance."
      />

      <Button
        label="Add a credential"
        block
        onPress={() => setCreating(true)}
        leading={<Icon name="add" size={18} />}
        accessibilityHint="Opens a provider picker, then a form that warns the key cannot be read back"
      />

      {unrestrictedCount > 0 && !query.isPending ? (
        <Notice
          tone="warning"
          title={`${unrestrictedCount} ${unrestrictTitle(unrestrictedCount)}`}
          body="With no allowlist, any OpenRouter key on the account can spend this provider key on any model it can reach. The allowlists are set at openrouter.ai/settings/integrations; this app shows them but does not edit them."
        />
      ) : null}

      {presentProviders.length > 1 ? (
        <View style={{ gap: theme.spacing.xs }}>
          <SectionHeader title="Filter by provider" />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRow}
            accessibilityLabel="Filter credentials by provider"
          >
            <FilterPill
              label="All"
              selected={filter === null}
              onPress={() => setFilter(null)}
              accessibilityLabel="Show credentials for every provider"
            />
            {presentProviders.map((slug) => (
              <FilterPill
                key={slug}
                label={providerNames.get(slug) ?? slug}
                selected={filter === slug}
                onPress={() => setFilter(slug)}
                accessibilityLabel={`Show only ${providerNames.get(slug) ?? slug} credentials`}
              />
            ))}
          </ScrollView>
        </View>
      ) : null}

      <SectionHeader title="In the order OpenRouter tries them" />

      {query.isPending ? <SkeletonList rows={4} /> : null}

      {query.isError ? (
        <ErrorState error={query.error as ApiError} onRetry={() => void query.refetch()} />
      ) : null}

      {!query.isPending && !query.isError && all.length === 0 ? (
        <EmptyState
          title="No provider credentials"
          body="Adding one lets OpenRouter call that provider using your own key, so requests to it are billed by the provider instead of drawing down OpenRouter credit. It is entirely optional — everything else in this app works without it."
          action={
            <Button
              label="Add a credential"
              onPress={() => setCreating(true)}
              leading={<Icon name="add" size={16} />}
            />
          }
        />
      ) : null}

      {!query.isPending && !query.isError && all.length > 0 && visible.length === 0 ? (
        <EmptyState
          compact
          title="Nothing for this provider"
          body="Clear the filter to see every credential on the account."
          action={
            <Button
              label="Clear filter"
              variant="secondary"
              size="sm"
              onPress={() => setFilter(null)}
            />
          }
        />
      ) : null}

      {!query.isPending && !query.isError && visible.length > 0 ? (
        <Section gap={theme.spacing.sm}>
          {visible.map((credential) => (
            <CredentialRow
              key={credential.id}
              credential={credential}
              names={providerNames}
              workspaces={workspaceNames}
              busy={update.isPending || remove.isPending}
              onToggleDisabled={() => handleToggleDisabled(credential)}
              onDelete={() => confirmDelete(credential)}
            />
          ))}
        </Section>
      ) : null}

      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="caption" tone="tertiary">
          Sorted by sort order, lowest first — that is the order OpenRouter tries credentials in,
          with fallback credentials held back until the others for the same provider are exhausted.
          OpenRouter does not expose an endpoint for reordering them, and the web app is where that
          is changed.
        </Text>
        <Button
          label="Open BYOK settings"
          variant="secondary"
          size="sm"
          onPress={() => void Linking.openURL(BYOK_SETTINGS_URL)}
          leading={<Icon name="external" size={14} />}
          style={{ alignSelf: 'flex-start' }}
          accessibilityHint="Opens openrouter.ai in your browser, where allowlists and ordering are managed"
        />
      </View>

      <CreateByokSheet visible={creating} onClose={() => setCreating(false)} />

      <Sheet
        visible={pendingDelete !== null}
        onRequestClose={() => setPendingDelete(null)}
        dismissible={!remove.isPending}
        title={
          pendingDelete
            ? `Delete ${displayName(pendingDelete, providerNames)}?`
            : 'Delete credential'
        }
        subtitle="This cannot be undone"
      >
        <View style={{ gap: theme.spacing.lg }}>
          <Notice
            tone="danger"
            title="The stored key material is wiped"
            body="Deleting a BYOK credential soft-deletes it and destroys the encrypted copy of the provider key OpenRouter holds. Because the key is never returned by any route, there is no way to recover it afterwards — you would have to paste a fresh key in from the provider's own dashboard."
          />
          <Notice
            tone="warning"
            title="Requests will start failing, not switching"
            body="Until another credential covers the same provider, requests routed to it will error rather than quietly falling back to OpenRouter credit."
          />
          {remove.error ? <ErrorState error={remove.error as ApiError} compact /> : null}
          <View style={styles.sheetActions}>
            <Button
              label="Keep it"
              variant="ghost"
              onPress={() => setPendingDelete(null)}
              style={styles.sheetButton}
            />
            <Button
              label="Delete permanently"
              variant="destructive"
              onPress={handleConfirmDelete}
              loading={remove.isPending}
              style={styles.sheetButton}
              accessibilityHint="Wipes the stored key material. This cannot be undone."
            />
          </View>
        </View>
      </Sheet>
    </Screen>
  );
}

function unrestrictTitle(count: number): string {
  return count === 1 ? 'credential has no allowlist' : 'credentials have no allowlist';
}

const styles = StyleSheet.create({
  pill: { justifyContent: 'center' },
  filterRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingRight: 8 },
  toggleRow: { flexDirection: 'row', alignItems: 'center' },
  toggleText: { flex: 1, gap: 2 },
  switchTrack: { borderWidth: 0.5, justifyContent: 'center', paddingHorizontal: 2 },
  switchThumb: {},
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
  closeButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  sheetBody: { maxHeight: '72%' },
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  sheetButton: { flexGrow: 1, flexShrink: 1, flexBasis: 132 },
  sheetButtonWide: { flexBasis: 200 },
  providerButton: { justifyContent: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 2 },
  secretRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  restrictionRow: { paddingBottom: 10, gap: 2 },
  rowActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
});
