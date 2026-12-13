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

import { openExternal } from '../lib/external';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  type ListRenderItem,
} from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { Icon } from '../components/ui/Icon';
import * as ScreenCapture from 'expo-screen-capture';
import { useRouter } from 'expo-router';

import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
  Button,
  Chip,
  Disclosure,
  EmptyState,
  ErrorState,
  isOfflinePending,
  InlineLink,
  ListRow,
  NoKeyState,
  Notice,
  PartialNotice,
  announce,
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
import {
  deleteIsConverged,
  settleOrPaused,
  useByokCredentials,
  useCreateByokCredential,
  useDeleteByokCredential,
  useUpdateByokCredential,
  useWorkspaces,
} from '../hooks/queries';
import { fetchByokCredentials, fetchProviders } from '../lib/api/openrouter';
import { ApiError, toApiError } from '../lib/api/errors';
import { useIsOnline } from '../hooks/useTabWarm';
import type { ByokCredential, Provider } from '../lib/api/schemas';
import { formatTimestamp } from '../lib/format/dates';
import {
  useCan,
  useCredentialEpoch,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
} from '../state/credential';
import { Spacing } from '../theme/tokens';
import { haptics, useTheme } from '../theme/ThemeProvider';

/**
 * BYOK credentials are managed in the web UI. Not in `capabilities.ts` because
 * that file is not this screen's to edit; the URL is documented by OpenRouter's
 * BYOK guide and the endpoint comment on `deleteByokCredential`.
 */
const BYOK_SETTINGS_URL = 'https://openrouter.ai/settings/integrations';

/**
 * One Load-more page. The first page comes from `useByokCredentials` (the
 * server's own page size); later pages are fetched at this size by offset
 * until the server-reported `totalCount` is covered, so the counts, the
 * unrestricted warning and the provider filter always describe the fetched
 * set — and say so ("of those shown") while the set is short.
 */
const BYOK_PAGE_SIZE = 25;

/**
 * Pause after the last keystroke before the provider-filter count is
 * announced to assistive technology (a11y-platform#9) — the same debounce
 * the models and keys searches use. Announcing per keystroke would talk
 * over the reader; never announcing left VoiceOver users with no
 * confirmation of what the search returned.
 */
const ANNOUNCE_DEBOUNCE_MS = 500;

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
  return { value: workspaces.get(id) ?? 'Unknown workspace', detail: id.slice(0, 8) };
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
      accessibilityRole="radio"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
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
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid' as const,
              borderRadius: theme.radius.pill,
            }
          : null,
      ]}
    >
      <Text variant="caption" tone={selected ? 'accent' : 'secondary'} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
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
function CreateByokSheet({
  visible,
  onClose,
  onCreated,
}: {
  visible: boolean;
  onClose: () => void;
  /** Fired on create success so the screen can reconcile pagination state. */
  onCreated?: () => void;
}) {
  const theme = useTheme();
  const tier = useCredentialTier();
  const create = useCreateByokCredential(tier);
  const providers = useProviders(visible);
  const workspaces = useWorkspaces(tier, visible);

  const [step, setStep] = useState<'provider' | 'form'>('provider');
  const [search, setSearch] = useState('');
  const [form, setForm] = useState<CreateState>(EMPTY_CREATE);

  // Screen-capture protection while the provider key is revealed. The
  // toggle handler awaits prevent BEFORE flipping reveal on (so no plaintext
  // frame paints first); this effect is the deduped backstop + cleanup.
  useEffect(() => {
    if (!form.reveal) return;
    void ScreenCapture.preventScreenCaptureAsync().catch(() => {});
    return () => {
      void ScreenCapture.allowScreenCaptureAsync().catch(() => {});
    };
  }, [form.reveal]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // See Connect: reveal still flips when capture protection cannot engage,
  // but the secret field's hint then says protection is unavailable.
  const [captureBlocked, setCaptureBlocked] = useState(false);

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

  // Announce the settled filter count (a11y-platform#9), mirroring models:
  // only while a search is applied on the provider step, only once per
  // distinct count, re-armed when the search clears so searching the same
  // term again announces again. The full catalogue count on load is not
  // news, and the form step's retained search is not a filter anyone is
  // looking at any more.
  const providerFiltering = search.trim() !== '';
  const providerCountLine =
    providers.data !== undefined && providerFiltering
      ? `${filteredProviders.length} of ${providers.data.length} providers match`
      : null;
  const lastAnnouncedProviderCount = useRef<string | null>(null);
  useEffect(() => {
    if (step !== 'provider' || providerCountLine === null) {
      lastAnnouncedProviderCount.current = null;
      return;
    }
    if (lastAnnouncedProviderCount.current === providerCountLine) return;
    const timer = setTimeout(() => {
      lastAnnouncedProviderCount.current = providerCountLine;
      announce(providerCountLine);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [providerCountLine, step]);

  const reset = useCallback(() => {
    setStep('provider');
    setSearch('');
    setForm(EMPTY_CREATE);
    setConfirmDiscard(false);
    // The raw provider key lives in exactly two places: this component's state
    // and TanStack Query's `mutation.variables`. `POST /byok` is the one POST
    // in this app whose *request* rather than its response carries the secret,
    // so clearing the state alone would leave a copy of somebody else's
    // provider key sitting in a mutation record. `reset()` detaches the sheet
    // from that record, and the create mutation's `gcTime: 0` evicts the
    // record on the next tick — the copy does not outlive this sheet. Nothing
    // here is ever written to storage or a log — the sheet is the only place
    // the plaintext key exists in this app.
    create.reset();
  }, [create]);

  /**
   * Dirty means the user has typed something whose re-entry costs them:
   * the pasted provider key above all, plus the name, the behaviour flags
   * and the scope choice. Merely having picked a provider (or typed a
   * search) is not dirty — closing then loses nothing they put in.
   */
  const isDirty =
    form.secret !== '' ||
    form.name !== '' ||
    form.isFallback ||
    form.isRequired ||
    form.isByokOnly ||
    form.scope !== 'global' ||
    form.workspaceId !== null;

  const forceClose = useCallback(() => {
    reset();
    onClose();
  }, [onClose, reset]);

  const handleClose = useCallback(() => {
    // Same rule as the account-key sheet: a create in flight cannot be
    // abandoned, because the server-side credential would exist with nobody
    // holding a copy of its name in this app.
    if (create.isPending) return;
    // Scrim, X and Cancel all land here. A typed provider key is painful to
    // re-acquire, so a dirty close confirms first instead of silently
    // discarding it.
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    forceClose();
  }, [create.isPending, forceClose, isDirty]);

  /**
   * Hardware/predictive back (Sheet's `onBackRequest`, distinct from the
   * scrim/X close above): on the form step it steps back to the provider
   * picker with the typed form retained; on the picker step it closes —
   * through the same discard confirmation when the retained form is dirty.
   */
  const handleBackRequest = useCallback(() => {
    if (create.isPending) return;
    if (step === 'form') {
      setStep('provider');
      return;
    }
    handleClose();
  }, [create.isPending, handleClose, step]);

  // While a create is in flight the user cannot step back to the picker or
  // pick a different provider: the create error renders only on the form
  // step (stepping back would hide it), and picking another provider would
  // retain the typed secret — a retry would then send the first provider's
  // key to the second provider.
  const chooseProvider = useCallback(
    (slug: string) => {
      if (create.isPending) return;
      setForm((current) => ({ ...current, provider: slug }));
      setStep('form');
    },
    [create.isPending]
  );

  const backToProviders = useCallback(() => {
    if (create.isPending) return;
    setStep('provider');
  }, [create.isPending]);

  const setSecret = useCallback((secret: string) => {
    setForm((current) => ({ ...current, secret, reveal: false }));
    setCaptureBlocked(false);
  }, []);

  const toggleReveal = useCallback(async () => {
    if (!form.reveal) {
      // Turning reveal ON: engage capture protection first, flip after.
      try {
        await ScreenCapture.preventScreenCaptureAsync();
        setCaptureBlocked(false);
      } catch {
        // Still flip: protection unavailable must not hide the user's own key.
        setCaptureBlocked(true);
      }
    } else {
      // Turning OFF flips immediately so masking paints before cleanup.
      setCaptureBlocked(false);
    }
    setForm((current) => ({ ...current, reveal: !current.reveal }));
  }, [form.reveal]);

  const trimmedSecret = form.secret.trim();
  const secretError =
    form.secret.length > 0 && trimmedSecret === '' ? 'A key cannot be only whitespace.' : null;

  /**
   * The workspace-scope field's three honest states. "Still loading" and
   * "failed to load" must never read as the verified fact "this account has
   * no workspaces" (which silently submits a global credential), so pending
   * shows a skeleton and a blocked submit, and error shows a retry with the
   * submit blocked — mirroring the workspaces screen's capsKnown pattern.
   * Only a settled, empty list earns the no-workspaces copy.
   */
  const workspaceRows = workspaces.data;
  const workspacesPending = workspaceRows === undefined && !workspaces.isError;
  const workspacesFailed = workspaceRows === undefined && workspaces.isError;
  const scopeBlocked = workspacesPending || workspacesFailed;
  const online = useIsOnline();
  const providersOfflinePending = isOfflinePending(
    providers.isPending,
    providers.fetchStatus,
    online
  );
  const workspacesOfflinePending = isOfflinePending(
    workspacesPending,
    workspaces.fetchStatus,
    online
  );

  const canSubmit =
    form.provider != null && trimmedSecret.length > 0 && !create.isPending && !scopeBlocked;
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
          onCreated?.();
          reset();
          onClose();
        },
      }
    );
  }, [canSubmit, create, form, needsWorkspace, onClose, onCreated, reset, trimmedSecret]);

  const createError = create.error ? (create.error as ApiError) : null;
  const selectedProvider = form.provider
    ? (providers.data ?? []).find((provider) => provider.slug === form.provider)
    : undefined;

  return (
    <Sheet
      visible={visible}
      testID="byok-create-sheet"
      onRequestClose={handleClose}
      onBackRequest={handleBackRequest}
      dismissible={!create.isPending}
      title={step === 'provider' ? 'Choose a provider' : 'Add a provider credential'}
      subtitle={
        step === 'provider'
          ? 'The list comes from OpenRouter, not from typing'
          : 'OpenRouter, via this Management key'
      }
    >
      {confirmDiscard ? (
        <View style={{ gap: theme.spacing.md }}>
          <Notice
            tone="warning"
            title="Discard changes to this credential?"
            body="The provider key and details you entered will be lost. You would have to paste the key in again."
          />
          <View style={{ gap: theme.spacing.md }}>
            <Button
              label="Keep editing"
              variant="secondary"
              block
              onPress={() => setConfirmDiscard(false)}
              disabled={create.isPending}
            />
            <Button
              label="Discard changes"
              variant="destructive"
              filledDanger
              block
              onPress={forceClose}
              disabled={create.isPending}
            />
          </View>
        </View>
      ) : null}
      {step === 'provider' ? (
        <View style={{ gap: theme.spacing.md }}>
          {/* Defense in depth: the create error normally renders on the form
              step, but if the user is somehow on the picker while a create
              failed or is in flight, the failure must still be visible here
              rather than silently hidden. */}
          {createError ? <ErrorState error={createError} compact /> : null}
          <TextField
            variant="search"
            label="Search providers"
            hint="Matches provider names and slugs."
            value={search}
            onChangeText={setSearch}
            onClear={() => setSearch('')}
            clearAccessibilityLabel="Clear provider search"
            placeholder="OpenAI, Anthropic, Google…"
            returnKeyType="search"
          />

          {providersOfflinePending ? (
            <ErrorState
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={() => void providers.refetch()}
              busy={providers.isFetching}
              compact
            />
          ) : providers.isPending ? (
            <SkeletonList rows={5} />
          ) : null}

          {providers.isError ? (
            <ErrorState
              error={providers.error as ApiError}
              onRetry={() => void providers.refetch()}
              busy={providers.isFetching}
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
                  disabled={create.isPending}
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

          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              Provider
            </Text>
            <Pressable
              onPress={backToProviders}
              disabled={create.isPending}
              accessibilityRole="button"
              accessibilityState={{ disabled: create.isPending }}
              accessibilityLabel={`Provider ${selectedProvider?.name ?? form.provider}. Tap to change`}
              accessibilityHint="Returns to the provider list"
              style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
                styles.providerButton,
                focused
                  ? {
                      outlineColor: theme.colors.accent,
                      outlineWidth: 2,
                      outlineStyle: 'solid' as const,
                    }
                  : null,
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
          </View>

          <TextField
            testID="byok-secret"
            label="Provider key"
            hint={
              captureBlocked && form.reveal
                ? 'Screen-capture protection is unavailable on this device, so this key can be captured while it is shown.'
                : "Paste the key from the provider's own dashboard. This app does not store it."
            }
            error={secretError}
            mono
            inputFontSize={16}
            value={form.secret}
            onChangeText={setSecret}
            editable={!create.isPending}
            secure={!form.reveal}
            onSecureToggle={() => void toggleReveal()}
            secureToggleLabel={form.reveal ? 'Hide the provider key' : 'Show the provider key'}
            placeholder="The provider's API key"
            autoComplete="off"
          />

          <TextField
            label="Name"
            autoCapitalize="words"
            hint="Optional. Helps you tell two keys for the same provider apart."
            value={form.name}
            onChangeText={(name) => setForm((current) => ({ ...current, name }))}
            placeholder="Work laptop, personal, CI…"
            returnKeyType="done"
            editable={!create.isPending}
          />

          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              Workspace scope
            </Text>
            {workspacesOfflinePending ? (
              <ErrorState
                error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                onRetry={() => void workspaces.refetch()}
                busy={workspaces.isFetching}
                compact
              />
            ) : workspacesPending ? (
              <>
                <Text variant="caption" tone="tertiary">
                  Reading workspaces…
                </Text>
                <SkeletonPulse accessibilityLabel={undefined}>
                  <Skeleton height={48} radius={theme.radius.sm} />
                </SkeletonPulse>
              </>
            ) : workspacesFailed ? (
              <ErrorState
                error={workspaces.error as ApiError}
                onRetry={() => void workspaces.refetch()}
                busy={workspaces.isFetching}
                compact
              />
            ) : workspaceRows && workspaceRows.length > 0 ? (
              <>
                <Text variant="caption" tone="tertiary">
                  Global means every workspace on the account can use this key.
                </Text>
                <Segmented
                  options={SCOPE_OPTIONS}
                  value={form.scope}
                  disabled={create.isPending}
                  onChange={(scope) =>
                    setForm((current) => ({ ...current, scope, workspaceId: null }))
                  }
                  accessibilityLabel="Workspace scope"
                />
                {form.scope === 'workspace' ? (
                  <Surface level="sunken" style={{ marginTop: theme.spacing.sm }}>
                    {workspaceRows.map((workspace, index) => {
                      const selected = form.workspaceId === workspace.id;
                      return (
                        <ListRow
                          key={workspace.id}
                          title={workspace.name}
                          subtitle={workspace.slug ?? undefined}
                          value={selected ? 'Selected' : 'Select'}
                          valueTone={selected ? 'accent' : 'secondary'}
                          disabled={create.isPending}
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
            ) : (
              <Text variant="caption" tone="tertiary">
                This account has no workspaces, so a credential here is always global.
              </Text>
            )}
            {workspaceError && !scopeBlocked ? (
              <Text variant="caption" tone="danger">
                {workspaceError}
              </Text>
            ) : null}
          </View>

          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              Behaviour
            </Text>
            <ToggleRow
              label="Fallback"
              detail="Only tried after the other credentials for this provider are exhausted."
              value={form.isFallback}
              disabled={create.isPending}
              onToggle={(isFallback) => setForm((current) => ({ ...current, isFallback }))}
            />
            <ToggleRow
              label="Required"
              detail="Requests must use this provider's key rather than fall back to OpenRouter credit."
              value={form.isRequired}
              disabled={create.isPending}
              onToggle={(isRequired) => setForm((current) => ({ ...current, isRequired }))}
            />
            <ToggleRow
              label="BYOK only"
              detail="This provider serves only requests backed by your own key."
              value={form.isByokOnly}
              disabled={create.isPending}
              onToggle={(isByokOnly) => setForm((current) => ({ ...current, isByokOnly }))}
            />
          </View>

          <View style={{ gap: theme.spacing.xs }}>
            <Notice
              tone="warning"
              title="No allowlists on this credential"
              body={`This credential is created with no allowlists — ${
                form.scope === 'workspace' ? 'any key in this workspace' : 'any key on this account'
              } can use it for any model.`}
            />
            <InlineLink
              role="link"
              label="Set allowlists at openrouter.ai/settings/integrations"
              onPress={() => openExternal(BYOK_SETTINGS_URL)}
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

/**
 * Memoized so a `FlatList` re-render that does not touch this credential (a
 * Load-more page landing, the create sheet opening, another row's toggle
 * settling) does not re-render every card on a low-end phone. The callbacks
 * are the screen's stable `useCallback`s taking the credential itself, so no
 * per-row closure is allocated by the list's `renderItem`.
 */
const CredentialRow = memo(function CredentialRow({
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
  onToggleDisabled: (credential: ByokCredential) => void;
  onDelete: (credential: ByokCredential) => void;
  busy: boolean;
}) {
  const theme = useTheme();
  const scope = scopeLabel(credential, workspaces);
  const flags = flagsFor(credential);
  const restricted = isRestricted(credential);
  const isDisabled = credential.disabled === true;
  const name = displayName(credential, names);
  const mask = credential.label;

  // Every visible fact inside the grouped identity node must be in this
  // label or a screen-reader user can never reach it: the allowlist
  // restriction lines, the allowed-models list, and the added date below
  // are all collapsed into this one stop.
  const a11y = [
    name,
    providerTitle(credential, names),
    mask ? `key ${mask}` : null,
    scope.value === 'Global'
      ? 'global, every workspace'
      : scope.value === 'Unknown workspace'
        ? `scoped to unknown workspace ${scope.detail}`
        : `scoped to ${scope.value}`,
    credential.sort_order == null
      ? 'try order not reported'
      : `try position ${credential.sort_order}`,
    ...flags.map((flag) => flag.label.toLowerCase()),
    allowlistCaption(credential),
    credential.allowed_models && credential.allowed_models.length > 0
      ? `allowed models: ${credential.allowed_models.join(', ')}`
      : null,
    credential.created_at ? `added ${formatTimestamp(credential.created_at)}` : null,
    isDisabled ? 'disabled' : null,
  ]
    .filter(Boolean)
    .join(', ');

  // Per-credential announced names: N cards each offering a bare "Disable"
  // is indistinguishable in the elements rotor / voice control, and Disable
  // is an immediate mutation. Name the credential (provider + masked snippet
  // included, so two unnamed same-provider credentials still differ).
  const subject = `${name}, ${providerTitle(credential, names)}${mask ? `, key ${mask}` : ''}`;
  return (
    <Surface level="base">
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
          detail={
            scope.value === 'Unknown workspace'
              ? `${scope.detail} · ${credential.sort_order == null ? DASH : `Order ${credential.sort_order}`}`
              : credential.sort_order == null
                ? DASH
                : `Order ${credential.sort_order}`
          }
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
          accessibilityLabel={`${isDisabled ? 'Enable' : 'Disable'} ${subject}`}
          variant="secondary"
          size="sm"
          onPress={() => onToggleDisabled(credential)}
          disabled={busy}
          accessibilityHint={
            isDisabled
              ? 'Lets OpenRouter use this credential again'
              : 'Stops OpenRouter using this credential without deleting it'
          }
        />
        <Button
          label="Delete"
          accessibilityLabel={`Delete ${subject}`}
          variant="destructive"
          size="sm"
          onPress={() => onDelete(credential)}
          disabled={busy}
          leading={<Icon name="delete" size={14} />}
          accessibilityHint="Opens a confirmation. Deletion wipes the key material and cannot be undone."
        />
      </View>
    </Surface>
  );
});

/**
 * Stable `FlatList` plumbing, module-scope so neither identity changes across
 * renders: the credential id is the row identity, and the separator is the
 * `sm` gap the old mapped `Section` put between cards.
 */
const keyExtractor = (credential: ByokCredential): string => credential.id;

function ItemSeparator() {
  return <View style={styles.separator} />;
}

/* --------------------------------------------------------------- screen -- */

export default function ByokScreen() {
  const epoch = useCredentialEpoch();
  const tier = useCredentialTier();
  // Epoch-keyed remount: a credential swap drops all screen-local
  // pagination/filter/mutation state instead of merging account A's rows
  // into account B's list (items 21/55).
  return <ByokScreenInner key={`${epoch}:${tier ?? 'none'}`} />;
}

function ByokScreenInner() {
  const queryClient = useQueryClient();
  const router = useRouter();
  const theme = useTheme();
  const tier = useCredentialTier();
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  // `/api/v1/byok` is Management-key-only. `keys.manage` is the capability the
  // matrix currently exposes for the account-admin surface, and it is the same
  // credential class as this route; a dedicated `byok.manage` belongs in
  // `capabilities.ts`, which is not this screen's file to edit.
  const canManage = useCan('byok.manage');

  const query = useByokCredentials(tier, canManage);
  const online = useIsOnline();
  const offlinePending = isOfflinePending(query.isPending, query.fetchStatus, online);
  const workspacesQuery = useWorkspaces(tier, canManage);
  const update = useUpdateByokCredential(tier);
  const remove = useDeleteByokCredential(tier);
  // The stable functions, destructured once. `useMutation` returns a fresh
  // result object every render, so depending a `useCallback` on the whole
  // object rebuilt it — and with it every row's props — on every render,
  // defeating `CredentialRow`'s memo. `mutate` is a stable callback and
  // `reset` the observer's bound method; both keep identity for the life
  // of the observer, which is exactly the dep these callbacks need.
  const {
    mutate: updateMutate,
    reset: resetUpdate,
    isPending: updateIsPending,
    variables: updateVariables,
    error: updateError,
  } = update;
  const {
    mutate: removeMutate,
    reset: resetRemove,
    isPending: removeIsPending,
    error: removeError,
  } = remove;
  const refetchCredentials = query.refetch;
  const refetchWorkspaces = workspacesQuery.refetch;

  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ByokCredential | null>(null);

  // Pages beyond the hook's first page, appended by Load more. Kept in
  // screen state (not the query cache) because the optimistic toggle/delete
  // hooks patch the hook's `{data, totalCount}` list shape; extra pages are
  // merged over that list by id below, and pruned/patched locally on
  // toggle/delete so a row shown from an extra page never reads stale.
  const [extraCredentials, setExtraCredentials] = useState<ByokCredential[]>([]);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const lastToggleRef = useRef<{ id: string; disabled: boolean } | null>(null);

  // The providers query is read here (not only through `useProviderNames`)
  // so pull-to-refresh can refetch it too — the same query key, so this is
  // the same cache entry the sheet's copy reads.
  const providersQuery = useProviders(canManage);
  const refetchProviders = providersQuery.refetch;
  const providerNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const provider of providersQuery.data ?? [])
      map.set(provider.slug, provider.name ?? provider.slug);
    return map;
  }, [providersQuery.data]);
  const workspaceNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const workspace of workspacesQuery.data ?? []) map.set(workspace.id, workspace.name);
    return map;
  }, [workspacesQuery.data]);

  // The fetched set: the hook's first page merged with any Load-more pages,
  // deduped by id (a refreshed first page wins over a stale extra copy) and
  // in try-order. Header counts, the unrestricted warning and the provider
  // filter are all computed over this set — and qualified as "of those
  // shown" while the server total says more exist beyond it.
  const all = useMemo(() => {
    const page = query.data?.data ?? [];
    const seen = new Set(page.map((credential) => credential.id));
    const merged = [...page, ...extraCredentials.filter((c) => !seen.has(c.id))];
    return sortByOrder(merged);
  }, [query.data, extraCredentials]);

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

  const providerCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const credential of all) {
      if (credential.provider)
        counts.set(credential.provider, (counts.get(credential.provider) ?? 0) + 1);
    }
    return counts;
  }, [all]);

  // Announce the settled filtered count (mirrors the Keys tab), debounced.
  useEffect(() => {
    if (filter === null || query.isPending || query.isError) return;
    const timer = setTimeout(() => {
      announce(`${visible.length} of ${all.length} credentials shown`);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filter, visible.length, all.length, query.isPending, query.isError]);

  const unrestrictedCount = useMemo(
    () => all.filter((credential) => !isRestricted(credential)).length,
    [all]
  );
  const disabledCount = useMemo(
    () => all.filter((credential) => credential.disabled === true).length,
    [all]
  );

  /**
   * Enable/disable, with the failure path the security point of this screen
   * needs: the hook rolls the row back optimistically on error, so without
   * surfacing `update.error` a failed Disable reads as a dead tap — the row
   * flips back with no message. The error renders as a Notice above the
   * list (reset on the next toggle start), with an error haptic on the
   * rollback and a Retry that replays the same toggle.
   */
  const runToggle = useCallback(
    (id: string, disabled: boolean, previousDisabled: boolean) => {
      lastToggleRef.current = { id, disabled };
      // A new attempt clears the previous attempt's error first, so a stale
      // failure never sits above a toggle that is now running.
      resetUpdate();
      // Rows shown from an extra page are not in the hook's cache list, so
      // patch them locally (and roll that patch back on error below).
      setExtraCredentials((current) =>
        current.map((row) => (row.id === id ? { ...row, disabled } : row))
      );
      updateMutate(
        { id, input: { disabled } },
        {
          onSuccess: () => void haptics.success(),
          onError: () => {
            void haptics.error();
            setExtraCredentials((current) =>
              current.map((row) => (row.id === id ? { ...row, disabled: previousDisabled } : row))
            );
          },
        }
      );
    },
    [updateMutate, resetUpdate]
  );

  const handleToggleDisabled = useCallback(
    (credential: ByokCredential) => {
      runToggle(credential.id, credential.disabled !== true, credential.disabled === true);
    },
    [runToggle]
  );

  const retryToggle = useCallback(() => {
    const last = lastToggleRef.current;
    if (!last) return;
    runToggle(last.id, last.disabled, !last.disabled);
  }, [runToggle]);

  /**
   * After a credential is created or deleted, the local Load-more pagination
   * state is stale authority: `fetchedTotal` (from an earlier page fetch)
   * would keep winning the `Math.max(pageTotal, fetchedTotal)` long after the
   * invalidated first page reported the new total — a phantom shortfall with
   * a dead Load-more after delete, or a stranded "no further credentials"
   * after create. Clearing both makes the refetched first page the sole
   * authority (never a decrement: other-account changes make that wrong too).
   */
  const reconcilePagination = useCallback(() => {
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
  }, []);

  const handleConfirmDelete = useCallback(() => {
    if (!pendingDelete || removeIsPending) return;
    const deletedId = pendingDelete.id;
    const finishDelete = () => {
      void haptics.success();
      setExtraCredentials((current) => current.filter((row) => row.id !== deletedId));
      setPendingDelete(null);
      reconcilePagination();
    };
    removeMutate(deletedId, {
      onSuccess: finishDelete,
      // A 404 means the record is already gone (e.g. the success response
      // was lost): the delete converged, so run the same cleanup instead of
      // leaving the sheet open with an error for a credential that no longer
      // exists — and, for a Load-more row, resurrecting it from
      // `extraCredentials` indefinitely.
      onError: (error) => {
        if (deleteIsConverged(error)) finishDelete();
      },
    });
  }, [pendingDelete, reconcilePagination, removeMutate, removeIsPending]);

  /**
   * Append the next page (by offset into the fetched set) until the server
   * total is covered. An empty or fully-duplicate page marks the list
   * exhausted so Load more cannot loop against a total the rows belie.
   */
  const loadMoreCredentials = useCallback(async () => {
    if (loadingMore) return;
    const epochAtCall = useCredentialStore.getState().epoch;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await fetchByokCredentials({ offset: all.length, limit: BYOK_PAGE_SIZE });
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      const rows = page.data ?? [];
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const known = new Set(all.map((credential) => credential.id));
      const fresh = rows.filter((row) => !known.has(row.id));
      if (fresh.length === 0) {
        setLoadMoreExhausted(true);
      } else {
        setExtraCredentials((current) => [...current, ...fresh]);
      }
    } catch (error) {
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      setLoadMoreError(toApiError(error));
    } finally {
      setLoadingMore(false);
    }
  }, [all, loadingMore]);

  /**
   * Pull-to-refresh refetches everything the screen reads — credentials,
   * workspaces (scope names) and the provider catalogue (provider names) —
   * not just the headline list, so the "Updated" stamp never claims
   * freshness for names it did not re-read. Extra pages are dropped; the
   * refreshed first page plus Load more rebuilds the fetched set.
   */
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      setExtraCredentials([]);
      setFetchedTotal(null);
      setLoadMoreExhausted(false);
      setLoadMoreError(null);
      await settleOrPaused(queryClient, [
        refetchCredentials(),
        refetchWorkspaces(),
        refetchProviders(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [queryClient, refetchCredentials, refetchProviders, refetchWorkspaces]);

  /**
   * Opening the confirmation clears the previous attempt first.
   *
   * The mutation object outlives the sheet, so without this a failure from a
   * credential the user already gave up on reappeared above the *next* one's
   * confirmation — an error about a different row, read as this row's.
   */
  const confirmDelete = useCallback(
    (credential: ByokCredential) => {
      resetRemove();
      setPendingDelete(credential);
    },
    [resetRemove]
  );

  // The one credential id whose toggle is in flight, resolved once here so
  // `renderItem` (and the memoized rows) only re-render for the row whose
  // busy state actually flipped, not for every row on every toggle.
  const pendingToggleId = updateIsPending ? (updateVariables?.id ?? null) : null;

  const renderItem: ListRenderItem<ByokCredential> = useCallback(
    ({ item }) => (
      <CredentialRow
        credential={item}
        names={providerNames}
        workspaces={workspaceNames}
        busy={pendingToggleId === item.id}
        onToggleDisabled={handleToggleDisabled}
        onDelete={confirmDelete}
      />
    ),
    [providerNames, workspaceNames, pendingToggleId, handleToggleDisabled, confirmDelete]
  );

  /**
   * The header count is the fetched set, and `/byok` reports how many
   * credentials the account actually has. Printing the fetched set as the
   * total ("12 credentials" for an account with 40) is a quiet understatement
   * of the same list the reader is about to scroll; while the server total
   * says more exist, the header says "X of Y", the counts are qualified
   * "of those shown", and a shortfall Notice states the gap plainly.
   */
  const pageTotal = query.data?.totalCount ?? null;
  const totalCredentials =
    pageTotal !== null && fetchedTotal !== null
      ? Math.max(pageTotal, fetchedTotal)
      : (pageTotal ?? fetchedTotal);
  const hasShortfall = totalCredentials !== null && totalCredentials > all.length;
  const shownQualifier = hasShortfall ? ' of those shown' : '';
  const headerSummary = [
    hasShortfall
      ? `${all.length} of ${totalCredentials} credentials`
      : `${all.length} ${all.length === 1 ? 'credential' : 'credentials'}`,
    presentProviders.length > 0
      ? `${presentProviders.length} ${presentProviders.length === 1 ? 'provider' : 'providers'}${shownQualifier}`
      : null,
    disabledCount > 0 ? `${disabledCount} disabled${shownQualifier}` : null,
    unrestrictedCount > 0 ? `${unrestrictedCount} unrestricted${shownQualifier}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const toggleError = updateError ? toApiError(updateError) : null;

  // Stable primitives for the memoized list slots below: depending on the
  // whole query objects (fresh identities every render) would rebuild the
  // header/footer elements — and re-render the list chrome — on every
  // screen render, e.g. behind the create-sheet animation.
  const queryIsPending = query.isPending;
  const queryIsError = query.isError;
  const queryHasData = query.data !== undefined;
  const queryIsFetching = query.isFetching;
  const queryDataUpdatedAt = query.dataUpdatedAt;
  const queryError = query.error as ApiError | null;
  const allLength = all.length;
  const visibleLength = visible.length;
  const listRefreshing = refreshing || (query.isRefetching && !query.isPending);

  const listHeader = useMemo(
    () => (
      <View style={styles.header}>
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1" accessibilityRole="header">
            BYOK credentials
          </Text>
          <Text variant="caption" tone="tertiary" tabular>
            {offlinePending
              ? 'Offline — credentials not loaded yet'
              : queryIsPending
                ? 'Loading credentials…'
                : headerSummary}
          </Text>
          <FreshnessNote
            timestamp={queryDataUpdatedAt || null}
            suffix=""
            error={queryHasData && queryIsError ? (queryError as ApiError) : null}
          />
        </View>

        <Notice
          tone="info"
          title="Your provider keys, held by OpenRouter"
          body="An upstream provider's own key that OpenRouter calls with — encrypted at rest, never returned by any route, and billed to the provider, not your credit."
        />
        <Disclosure>
          <Text variant="caption" tone="secondary">
            Providers include OpenAI, Anthropic and Google. This app can only ever show a masked
            snippet of a credential, and Usage shows this spend separately from your credit balance.
          </Text>
        </Disclosure>

        {!(!queryIsPending && allLength === 0 && !(queryIsError && !queryHasData)) ? (
          <Button
            label="Add a credential"
            block
            onPress={() => setCreating(true)}
            leading={<Icon name="add" size={18} />}
            accessibilityHint="Opens a provider picker, then a form that warns the key cannot be read back"
          />
        ) : null}

        {unrestrictedCount > 0 && !queryIsPending ? (
          <Notice
            tone="warning"
            title={`${unrestrictedCount} ${unrestrictTitle(unrestrictedCount, hasShortfall)}`}
            body="With no allowlist, any OpenRouter key on the account can spend this provider key on any model it can reach. The allowlists are set at openrouter.ai/settings/integrations; this app shows them but does not edit them."
          />
        ) : null}

        {hasShortfall && totalCredentials !== null ? (
          <Notice
            tone="info"
            title={`Showing ${allLength} of ${totalCredentials} credentials`}
            body={`OpenRouter pages this list, so ${totalCredentials - allLength} ${
              totalCredentials - allLength === 1 ? 'credential is' : 'credentials are'
            } not listed here yet. The counts above are of those shown — load more to see the rest.`}
          />
        ) : null}

        {presentProviders.length > 1 ? (
          <View style={{ gap: theme.spacing.xs }}>
            <SectionHeader title="Filter by provider" />
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterRow}
              accessibilityRole="radiogroup"
              accessibilityLabel="Filter credentials by provider"
            >
              <FilterPill
                label={`All · ${allLength}`}
                selected={filter === null}
                onPress={() => setFilter(null)}
                accessibilityLabel={`All providers, ${allLength} credentials${hasShortfall ? ' of those shown' : ''}`}
              />
              {presentProviders.map((slug) => (
                <FilterPill
                  key={slug}
                  label={`${providerNames.get(slug) ?? slug} · ${providerCounts.get(slug) ?? 0}`}
                  selected={filter === slug}
                  onPress={() => setFilter(slug)}
                  accessibilityLabel={`${providerNames.get(slug) ?? slug}, ${providerCounts.get(slug) ?? 0} credentials${hasShortfall ? ' of those shown' : ''}`}
                />
              ))}
            </ScrollView>
          </View>
        ) : null}

        <SectionHeader title="In the order OpenRouter tries them" />

        {queryIsError && queryHasData ? (
          <PartialNotice failedCount={1} noun="refresh" onRetry={() => void refetchCredentials()} />
        ) : null}

        {toggleError ? (
          <View style={{ gap: theme.spacing.sm }}>
            <Notice
              tone="danger"
              alert
              title="Couldn't change this credential"
              body={`${toggleError.message} The credential was restored to its previous state — it was not changed.`}
            />
            <Button
              label="Retry"
              variant="secondary"
              size="sm"
              onPress={retryToggle}
              style={{ alignSelf: 'flex-start' }}
              accessibilityHint="Tries the same enable or disable again"
            />
          </View>
        ) : null}
      </View>
    ),
    [
      theme,
      offlinePending,
      queryIsPending,
      headerSummary,
      queryDataUpdatedAt,
      queryHasData,
      queryIsError,
      queryError,
      refetchCredentials,
      unrestrictedCount,
      hasShortfall,
      totalCredentials,
      allLength,
      presentProviders,
      providerNames,
      providerCounts,
      filter,
      retryToggle,
      toggleError,
    ]
  );

  const listEmptyComponent = useMemo(
    () =>
      queryIsPending ? (
        offlinePending ? (
          <ErrorState
            error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
            onRetry={() => void refetchCredentials()}
            busy={queryIsFetching}
          />
        ) : (
          <SkeletonList rows={4} />
        )
      ) : queryIsError && !queryHasData ? (
        <ErrorState
          error={queryError as ApiError}
          onRetry={() => void refetchCredentials()}
          busy={queryIsFetching}
        />
      ) : allLength === 0 ? (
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
      ) : visibleLength === 0 ? (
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
      ) : null,
    [
      queryIsPending,
      offlinePending,
      queryIsFetching,
      refetchCredentials,
      queryIsError,
      queryHasData,
      queryError,
      allLength,
      visibleLength,
    ]
  );

  const listFooter = useMemo(
    () => (
      <View style={styles.footer}>
        {hasShortfall && !queryIsPending ? (
          <View style={{ gap: theme.spacing.sm }}>
            {loadMoreError ? (
              <ErrorState
                error={loadMoreError}
                compact
                onRetry={() => void loadMoreCredentials()}
              />
            ) : null}
            {!loadMoreExhausted ? (
              <Button
                label="Load more credentials"
                variant="secondary"
                block
                loading={loadingMore}
                disabled={loadingMore}
                onPress={() => void loadMoreCredentials()}
                accessibilityHint="Fetches the next page of credentials from OpenRouter"
              />
            ) : (
              <Text variant="caption" tone="tertiary">
                OpenRouter returned no further credentials.
              </Text>
            )}
          </View>
        ) : null}

        <View style={{ gap: theme.spacing.sm }}>
          <Text variant="caption" tone="tertiary">
            Sorted by sort order, lowest first — the order OpenRouter tries credentials in, with
            fallback credentials held back. Reordering is changed in the web app.
          </Text>
          <Button
            label="Open BYOK settings"
            variant="secondary"
            size="sm"
            onPress={() => openExternal(BYOK_SETTINGS_URL)}
            leading={<Icon name="external" size={14} />}
            style={{ alignSelf: 'flex-start' }}
            accessibilityHint="Opens openrouter.ai in your browser, where allowlists and ordering are managed"
          />
        </View>
      </View>
    ),
    [
      theme,
      hasShortfall,
      queryIsPending,
      loadMoreError,
      loadMoreExhausted,
      loadingMore,
      loadMoreCredentials,
    ]
  );

  const byokRefreshControl = useMemo(
    () => (
      <RefreshControl
        refreshing={listRefreshing}
        onRefresh={() => void handleRefresh()}
        tintColor={theme.colors.textTertiary}
        colors={[theme.colors.accent]}
        progressBackgroundColor={theme.colors.surfaceElevated}
      />
    ),
    [listRefreshing, handleRefresh, theme]
  );

  if (credentialPending) {
    return (
      <Screen testID="byok-screen">
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1" accessibilityRole="header">
            BYOK credentials
          </Text>
        </View>
        <SkeletonList rows={4} />
      </Screen>
    );
  }
  if (credentialStatus === 'disconnected' || credentialStatus === 'invalid') {
    return (
      <Screen testID="byok-screen">
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1" accessibilityRole="header">
            BYOK credentials
          </Text>
        </View>
        <NoKeyState
          headline={
            credentialStatus === 'invalid' ? 'That key was rejected' : 'No account connected'
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to manage BYOK credentials.'
              : 'Connect an OpenRouter Management key to manage BYOK credentials.'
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
  if (!canManage) {
    return (
      <Screen testID="byok-screen">
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1" accessibilityRole="header">
            BYOK credentials
          </Text>
        </View>
        <Text variant="caption" tone="tertiary">
          Bring-your-own-key credentials are part of the account-admin surface, which only a
          Management key can reach.
        </Text>
        <ManagementGate capability="byok.manage" />
      </Screen>
    );
  }

  // The credential list is a virtualized `FlatList` under `Screen
  // scroll={false}`, not every row mapped into Screen's ScrollView (the
  // Members/Keys precedent): an account can carry far more credentials than
  // one page renders at once (Load more appends pages into `visible`), and
  // mounting them all up front is mount-time jank on a low-end phone. The
  // header, empty states and Load-more footer ride the list's own slots, so
  // pull-to-refresh stays on the list itself.
  return (
    <Screen
      scroll={false}
      testID="byok-screen"
      onRefresh={() => void handleRefresh()}
      refreshing={refreshing || (query.isRefetching && !query.isPending)}
    >
      <FlatList
        testID="byok-list"
        style={styles.flex}
        data={visible}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        ItemSeparatorComponent={ItemSeparator}
        // No `getItemLayout`: rows vary in height by design (flag chips wrap,
        // the allowed-models line wraps, the added date is conditional).
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={5}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.listContent}
        refreshControl={byokRefreshControl}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmptyComponent}
        ListFooterComponent={listFooter}
      />

      <CreateByokSheet
        visible={creating}
        onClose={() => setCreating(false)}
        onCreated={reconcilePagination}
      />

      <Sheet
        visible={pendingDelete !== null}
        onRequestClose={() => {
          if (removeIsPending) return;
          setPendingDelete(null);
        }}
        dismissible={!removeIsPending}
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
          {removeError ? <ErrorState error={removeError as ApiError} compact /> : null}
          <View style={{ gap: theme.spacing.md }}>
            <Button
              label="Keep it"
              variant="secondary"
              block
              onPress={() => {
                if (removeIsPending) return;
                setPendingDelete(null);
              }}
              disabled={removeIsPending}
            />
            <Button
              label="Delete permanently"
              variant="destructive"
              filledDanger
              block
              onPress={handleConfirmDelete}
              loading={removeIsPending}
              accessibilityHint="Wipes the stored key material. This cannot be undone."
            />
          </View>
        </View>
      </Sheet>
    </Screen>
  );
}

function unrestrictTitle(count: number, qualified = false): string {
  const noun = count === 1 ? 'credential has' : 'credentials have';
  return qualified ? `of those shown ${noun} no allowlist` : `${noun} no allowlist`;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  // The 640 cap mirrors `Screen`'s scroll-content cap (and the Members/Keys
  // lists): pixel-identical at phone widths, centred and readable on
  // tablet/web, where `scroll={false}` would otherwise stretch the
  // credential cards edge to edge.
  listContent: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.huge,
  },
  // The header carries the blocks that used to be direct children of Screen's
  // ScrollView, at its `xl` gap; the trailing `xl` pad is the gap that stood
  // between the "In the order…" header and the first card.
  header: { paddingTop: Spacing.sm, paddingBottom: Spacing.xl, gap: Spacing.xl },
  footer: { paddingTop: Spacing.xl, gap: Spacing.xl },
  separator: { height: Spacing.sm },
  pill: { justifyContent: 'center' },
  filterRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingRight: 8 },
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  sheetButton: { flexGrow: 1, flexShrink: 1, flexBasis: 132 },
  sheetButtonWide: { flexBasis: 200 },
  providerButton: { justifyContent: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 2 },
  flagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  restrictionRow: { paddingBottom: 10, gap: 2 },
  rowActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
});
