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

import { openExternalOrSay } from '../lib/external';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  findNodeHandle,
  type ListRenderItem,
} from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { Icon, RowCheck, RowChevron } from '../components/ui/Icon';
import * as Clipboard from 'expo-clipboard';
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
  useScreenRefreshDisabled,
} from '../components/ui';
import { NO_KEY_HEADLINES } from '../components/ui/States';
import {
  credentialWriteGuard,
  deleteIsConverged,
  isAmbiguousCreateFailure,
  settleOrPaused,
  useByokCredentials,
  useCreateByokCredential,
  useDeleteByokCredential,
  useUpdateByokCredential,
  useWorkspaces,
  WORKSPACES_STALE_TIME,
} from '../hooks/queries';
import { fetchByokCredentials, fetchProviders } from '../lib/api/openrouter';
import { ApiError, retryAfterRemainingMs, toApiError } from '../lib/api/errors';
import { useIsOnline, useTabFocused } from '../hooks/useTabWarm';
import {
  rememberCopiedSecretIfSlotFree,
  rememberCopiedSecretSecondary,
} from '../lib/storage/clipboardSecret';
import { acquireScreenCaptureProtection, hasCaptureProtectionGap } from '../lib/screenCapture';
import { currentWipeGeneration, isWipeGenerationCurrent } from '../lib/storage/clearAll';
import type { ByokCredential, Provider } from '../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../lib/format/dates';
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

/**
 * Providers shown before "Show more" in the create sheet's picker (#14):
 * mounting the whole ~60-row catalogue non-virtualized (and re-rendering
 * every row per search keystroke) janked opening/typing on a low-end phone.
 * Mirrors the guardrails picker's cap.
 */
const PROVIDER_PAGE_SIZE = 20;

/** Hard cap for the provider picker's mounted rows, mirroring both sibling
 *  pickers: Show-more paging stops here and the remainder is named instead
 *  of mounting the whole public catalogue non-virtualized in the sheet. */
const PROVIDER_WINDOW_CAP = 100;

/** Hard cap for the create sheet's workspace picker (#9, mirroring the
 *  guardrails picker's `PICKER_WINDOW_CAP`): Show-more paging stops here and
 *  the remainder is named ("N more — refine search") instead of mounting an
 *  unbounded roster non-virtualized inside the sheet. */
const WORKSPACE_WINDOW_CAP = 100;

/** The public provider catalogue's `staleTime`, exported so pull-to-refresh
 *  can stale-gate its secondary refetch on the same clock the hook uses
 *  instead of re-downloading a catalogue that changes rarely. */
export const PROVIDERS_STALE_TIME_MS = 60 * 60_000;

/** Upper bound for a pasted provider key (#26): real provider keys are well
 * under a few hundred characters, so 8192 is generous headroom that still
 * stops a whole copied document from being retained and POSTed. */
const SECRET_MAX_LENGTH = 8192;

/**
 * Screen-local alias for the shared `announce()` (#17): that helper now owns
 * the web path itself (singleton visually-hidden aria-live region, never
 * calling `announceForAccessibility` on web), so a screen-local web region
 * here would double- (with the sheet mounted, triple-) speak every
 * confirmation. `say` is therefore a thin, stable alias; native behaviour
 * is unchanged.
 */
function useByokAnnounce() {
  const say = useCallback((msg: string) => {
    announce(msg);
  }, []);
  return { say };
}

/**
 * Move accessibility/DOM focus to a freshly mounted region (#24): iOS
 * `setAccessibilityFocus` on the node (a plain View is a no-op there, so
 * callers pass accessible/header hosts or real inputs), web `.focus()`.
 * Android is a no-op — `setAccessibilityFocus` is an empty stub there and
 * the accompanying `say()` announcement orients TalkBack instead.
 */
/**
 * Best-effort caret readout/restore for the reveal toggle (#0): the Sheet's
 * secure remount recreates the secret TextInput, dropping both keyboard
 * focus and the caret. The native readout rides `TextField`'s
 * `onSelectionChange` passthrough, tracked continuously in a ref by the
 * secret field; the web DOM properties are the fallback readout. Restore
 * is imperative — RN's instance `setSelection`, the DOM
 * `setSelectionRange` — so the field stays uncontrolled while typing.
 * Every probe is capability-checked: a shape the platform does not carry
 * is simply skipped, never thrown.
 */
type InputSelection = { start: number; end: number };

function readInputSelection(input: unknown): InputSelection | null {
  const candidate = input as
    { selectionStart?: unknown; selectionEnd?: unknown } | null | undefined;
  if (
    candidate &&
    typeof candidate.selectionStart === 'number' &&
    typeof candidate.selectionEnd === 'number'
  ) {
    return { start: candidate.selectionStart, end: candidate.selectionEnd };
  }
  return null;
}

function applyInputSelection(input: unknown, selection: InputSelection): void {
  const candidate = input as
    | {
        setSelection?: (start: number, end: number) => void;
        setSelectionRange?: (start: number, end: number) => void;
      }
    | null
    | undefined;
  if (!candidate) return;
  if (typeof candidate.setSelection === 'function') {
    candidate.setSelection(selection.start, selection.end);
  } else if (typeof candidate.setSelectionRange === 'function') {
    candidate.setSelectionRange(selection.start, selection.end);
  }
}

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
 * Card-shaped loading skeleton (#3): a real credential card is ~210pt, so
 * `SkeletonList`'s 66pt ListRow rows made the first fold jump hundreds of
 * points when data landed on slow connections.
 */
function CredentialCardSkeletons({ count = 2 }: { count?: number }) {
  const theme = useTheme();
  return (
    <SkeletonPulse>
      <View style={{ gap: theme.spacing.sm }}>
        {Array.from({ length: count }).map((_, index) => (
          <Surface
            key={index}
            level="base"
            testID="byok-card-skeleton"
            style={{ minHeight: 210, paddingVertical: theme.spacing.md, gap: theme.spacing.sm }}
          >
            <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.xxs }}>
              <Skeleton width="55%" height={theme.type.body.lineHeight} />
              <Skeleton width="40%" height={theme.type.caption.lineHeight} />
            </View>
            <View
              style={{
                paddingHorizontal: theme.spacing.lg,
                flexDirection: 'row',
                gap: 6,
                marginTop: theme.spacing.sm,
              }}
            >
              <Skeleton width={88} height={22} radius={theme.radius.pill} />
              <Skeleton width={110} height={22} radius={theme.radius.pill} />
            </View>
            <View
              style={{ paddingHorizontal: theme.spacing.lg, gap: 2, marginTop: theme.spacing.sm }}
            >
              <Skeleton width="85%" height={theme.type.caption.lineHeight} />
              <Skeleton width="60%" height={theme.type.caption.lineHeight} />
              <Skeleton width="35%" height={theme.type.caption.lineHeight} />
            </View>
            <View
              style={{
                paddingHorizontal: theme.spacing.lg,
                flexDirection: 'row',
                gap: 10,
                marginTop: theme.spacing.md,
              }}
            >
              <Skeleton width={96} height={36} radius={theme.radius.md} />
              <Skeleton width={84} height={36} radius={theme.radius.md} />
            </View>
          </Surface>
        ))}
      </View>
    </SkeletonPulse>
  );
}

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
  const focused = useTabFocused();
  const query = useQuery<Provider[], ApiError>({
    queryKey: ['providers', 'public'],
    enabled,
    queryFn: ({ signal }) => fetchProviders(signal),
    staleTime: PROVIDERS_STALE_TIME_MS,
    gcTime: 24 * 60 * 60_000,
    // Focus-gated like anchors useModels/useProviderIconsQuery (#23): the
    // inherited defaults (window-focus off, reconnect on) left this public
    // catalogue never re-reading on a foreground return to the same tab
    // once its 60-minute staleTime passed — while still refetching it on
    // reconnect while blurred, for nobody.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
  });
  // Navigation-focus edge (the useRefetchOnTabReturn shape, kept local
  // because that hook is not exported): becoming focused again refetches
  // once when the catalogue has aged past staleTime. Foreground/reconnect
  // edges are owned by the focused policies above, so they stay off here.
  const wasFocusedRef = useRef(focused);
  const { isStale, refetch } = query;
  useEffect(() => {
    const wasFocused = wasFocusedRef.current;
    wasFocusedRef.current = focused;
    if (!enabled || !focused || wasFocused || !isStale) return;
    void refetch();
  }, [enabled, focused, isStale, refetch]);
  return query;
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
 * The delete confirmation's subject (#8): the same disambiguation the row
 * buttons carry — name, provider, masked snippet, scope — so two unnamed
 * same-provider credentials do not produce identical "Delete OpenAI?"
 * titles over different keys.
 */
function deleteSubject(
  credential: ByokCredential,
  names: Map<string, string>,
  workspaces: Map<string, string>,
  workspacesKnown = true
): string {
  const name = displayName(credential, names);
  const provider = providerTitle(credential, names);
  const scope = scopeLabel(credential, workspaces, workspacesKnown);
  return [
    name,
    name !== provider ? provider : null,
    credential.label ?? null,
    scope.value === 'Global' ? 'Global' : scope.value,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * `workspace_id: null` is a **global** credential — usable from every workspace
 * the account can reach. That is a real scope, not missing data, and it is the
 * widest blast radius on this screen, so it gets a word rather than a dash.
 */
function scopeLabel(
  credential: ByokCredential,
  workspaces: Map<string, string>,
  workspacesKnown = true
): { value: string; detail: string } {
  const id = credential.workspace_id;
  if (id == null) return { value: 'Global', detail: 'All workspaces' };
  // While the roster has not loaded (or failed uncached) the name is simply
  // not known yet (#22) — a neutral placeholder, reserving "Unknown
  // workspace" for a loaded roster that genuinely lacks the id.
  if (!workspacesKnown) return { value: 'Workspace', detail: 'Not loaded yet' };
  return { value: workspaces.get(id) ?? 'Unknown workspace', detail: id.slice(0, 8) };
}

/**
 * The scope fact at the delete decision point (#38): the row behind the sheet
 * shows the scope, but the confirmation itself said nothing about how widely
 * the credential could be used — for a global credential, that every
 * workspace can currently use the key about to be wiped is the fact the
 * decision turns on, so it is restated in the sheet body.
 */
function deleteScopeLine(
  credential: ByokCredential,
  workspaces: Map<string, string>,
  workspacesKnown = true
): string {
  const scope = scopeLabel(credential, workspaces, workspacesKnown);
  // A disabled credential is not currently usable by anyone (#9).
  if (credential.disabled === true) return 'Disabled — no workspace can currently use it';
  if (credential.workspace_id == null) return 'Global — every workspace can currently use it';
  if (!workspacesKnown) return 'Workspace — the workspace name has not loaded yet';
  if (scope.value === 'Unknown workspace')
    return `Unknown workspace (${scope.detail}) — only this workspace can currently use it`;
  return `${scope.value} — only this workspace can currently use it`;
}

/**
 * Ascending reported `sort_order`, lowest first. This is a display sort by
 * the reported order only: it does not by itself prove the runtime try
 * sequence — at runtime OpenRouter holds `is_fallback` credentials back
 * until the non-fallback ones for the same provider are exhausted, and
 * nothing here checks that the server encoded that hold-back into
 * `sort_order`, so a fallback with a lower reported order can display
 * first (its Fallback chip is the honest signal). The header/footer copy
 * says exactly that and no more.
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
  if (credential.declared_zdr === true)
    flags.push({ label: 'Zero data retention declared', tone: 'success' });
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
  const isDisabled = credential.disabled === true;
  if (!isRestricted(credential))
    return isDisabled
      ? 'No allowlists — currently disabled, so no key can use it until enabled'
      : 'No restrictions — usable by any key that can reach this scope, any user, on any model';
  const models = allowlistSize(credential.allowed_models);
  const keys = allowlistSize(credential.allowed_api_key_hashes);
  const users = allowlistSize(credential.allowed_user_ids);
  const part = (label: string, size: number | null) =>
    `${label}: ${size == null ? 'any' : `${size} allowed`}`;
  const parts = [part('Models', models), part('OpenRouter keys', keys), part('Users', users)].join(
    ' · '
  );
  // A disabled restricted credential keeps its allowlist sizes (the facts
  // still matter for when it is enabled) but must not read as currently
  // usable (#4).
  return isDisabled ? `Currently disabled — ${parts}` : parts;
}

function credentialCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'credential' : 'credentials'}`;
}

/**
 * Clears a pasted provider key from the clipboard, but only while it is still
 * the clipboard content (#30): the usual entry path is pasting from a
 * dashboard or password manager, and an uncleared copy stays pasteable
 * indefinitely (and syncs via Universal Clipboard / IME history). Clearing
 * only on equality means we never wipe something the user copied since.
 */
async function clearPastedSecretFromClipboard(
  secret: string,
  firstPastedSecret?: string
): Promise<void> {
  const trimmed = secret.trim();
  const firstPasted = (firstPastedSecret ?? '').trim();
  if (!trimmed && !firstPasted) return;
  // Read first, register nothing yet (#17): paste A, then edit one character
  // to B (the canonical fix-a-typo flow) and submit/discard B — the system
  // clipboard still holds A, which neither the submitted value nor a
  // registry entry freshly overwritten with B can match, so A would stay
  // pasteable forever while the wipe falsely reports it cleared. Blanking
  // on a match with EITHER the submitted secret or the first-pasted secret
  // covers both the unchanged paste and the paste-then-edit flow. Only a
  // value actually found on the clipboard is (re-)registered, afterwards:
  // if this direct clear is raced by a replacement, the registry's sweep
  // and wipe coverage still blank the found paste, and a mismatch (the user
  // copied something else since) registers nothing over their clipboard.
  try {
    const current = (await Clipboard.getStringAsync()).trim();
    const matched =
      (trimmed && current === trimmed ? trimmed : null) ??
      (firstPasted && current === firstPasted ? firstPasted : null);
    if (matched) {
      await Clipboard.setStringAsync('');
      rememberCopiedSecretSecondary(matched);
    }
  } catch {
    // Best effort only: a failed clear must not break submit/discard. The
    // first-pasted value is the one most likely still on the clipboard, so
    // it keeps sweep/wipe coverage when the read itself failed.
    rememberCopiedSecretSecondary(firstPasted || trimmed);
  }
}

/* --------------------------------------------------------------- notice -- */

/* ------------------------------------------------------------ filter pill -- */

/**
 * A 44pt filter chip. `Chip` renders the right visual but is sized for a
 * static badge and cannot take a `hitSlop`, so a tappable one would fall short
 * of the touch minimum; this wraps the same idea at a real target size.
 */
type WebKeyDownEvent = { key: string; preventDefault?: () => void; repeat?: boolean };

const FilterPill = memo(function FilterPill({
  pillIndex,
  label,
  selected,
  onPress,
  accessibilityLabel,
  tabbable = false,
  onWebKeyDown,
  pillRef,
}: {
  pillIndex: number;
  label: string;
  selected: boolean;
  onPress: (index: number) => void;
  accessibilityLabel: string;
  /** Web roving tab stop (#21): exactly one pill (the selected) is tabbable. */
  tabbable?: boolean;
  onWebKeyDown?: (index: number, event: WebKeyDownEvent) => void;
  pillRef?: (index: number, node: View | null) => void;
}) {
  const theme = useTheme();
  const press = useCallback(() => {
    void haptics.selection();
    onPress(pillIndex);
  }, [onPress, pillIndex]);
  const registerNode = useCallback(
    (node: View | null) => pillRef?.(pillIndex, node),
    [pillRef, pillIndex]
  );
  return (
    <Pressable
      ref={registerNode}
      onPress={press}
      accessibilityRole="radio"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected, checked: selected }}
      {...(Platform.OS === 'web'
        ? ({
            // RNW drops `accessibilityState` from the DOM: without
            // aria-checked a web SR hears no selected state (#21), and
            // Space scrolls instead of selecting (Enter only), so both are
            // wired by hand mirroring ToggleRow/Chip. Arrows/Home/End are
            // delegated to the parent's roving handler (Segmented pattern).
            tabIndex: tabbable ? 0 : -1,
            'aria-checked': selected,
            onKeyDown: (event: WebKeyDownEvent) => {
              if (event.repeat) return;
              if (event.key === ' ') {
                event.preventDefault?.();
                press();
                return;
              }
              onWebKeyDown?.(pillIndex, event);
            },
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
        styles.pill,
        {
          minHeight: 44,
          justifyContent: 'center',
          paddingHorizontal: theme.spacing.md,
          borderRadius: theme.radius.pill,
          borderWidth: theme.hairline,
          // Unselected uses `borderStrong`, not the hairline `border` (#2):
          // sunken fill + plain border is ~1.1:1 against the page in both
          // themes, so unselected pills read as floating text (the failure
          // Segmented's borderStrong rationale documents).
          borderColor: selected ? theme.colors.accent : theme.colors.borderStrong,
          backgroundColor: selected ? theme.colors.accentSubtle : theme.colors.surfaceSunken,
        },
        pressed || (hovered && !selected) ? { backgroundColor: theme.colors.surfacePressed } : null,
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
});

/* ------------------------------------------------------- create sheet -- */

/**
 * One memoized picker row (#14). The parent passes index-based
 * `onSelect(index)` / `onKeyDown(index, event)` callbacks whose identity is
 * stable across search keystrokes (the visible slice rides a ref in the
 * parent, guardrails-style), so a keystroke re-renders only rows whose
 * provider actually enters or leaves the visible slice.
 */
const ProviderRow = memo(function ProviderRow({
  index,
  name,
  slug,
  tabStop,
  disabled,
  showDivider,
  onRegisterRow,
  onSelect,
  onKeyDown,
}: {
  index: number;
  name: string;
  slug: string;
  /** Web roving tab stop (#15): the picked provider when in the slice, else the first row. */
  tabStop: boolean;
  disabled: boolean;
  showDivider: boolean;
  /** Writes this row's host node into the parent's roving-focus ref array. */
  onRegisterRow: (index: number, node: View | null) => void;
  onSelect: (index: number) => void;
  onKeyDown: (index: number, event: WebKeyDownEvent) => void;
}) {
  const theme = useTheme();
  const handlePress = useCallback(() => onSelect(index), [index, onSelect]);
  const registerNode = useCallback(
    (node: View | null) => onRegisterRow(index, node),
    [index, onRegisterRow]
  );
  return (
    <Pressable
      ref={registerNode}
      disabled={disabled}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={name === slug ? slug : `${name}, ${slug}`}
      accessibilityHint="Picks this provider and moves to the credential form"
      {...(Platform.OS === 'web'
        ? ({
            tabIndex: tabStop && !disabled ? 0 : -1,
            onKeyDown: (event: WebKeyDownEvent) => onKeyDown(index, event),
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
        showDivider
          ? { borderTopWidth: theme.hairline, borderTopColor: theme.colors.border }
          : null,
        !disabled && (pressed || hovered) ? { backgroundColor: theme.colors.surfacePressed } : null,
        // Inset focus ring (#3): the row spans the full width of an
        // overflow-hidden Surface, so a 2px outline drawn outside the box
        // is clipped to two horizontal bars on web. outlineOffset pulls
        // the ring inside the box instead.
        focused && !disabled
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineOffset: -2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          minHeight: 56,
          paddingVertical: theme.spacing.md,
          paddingHorizontal: theme.spacing.lg,
          gap: theme.spacing.md,
        }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text variant="body" tone={disabled ? 'disabled' : 'primary'} numberOfLines={2}>
            {name}
          </Text>
          <Text
            variant="caption"
            tone={disabled ? 'disabled' : 'tertiary'}
            numberOfLines={2}
            style={{ marginTop: theme.spacing.xxs }}
          >
            {slug}
          </Text>
        </View>
        {/* Static SVG chevron (the RowChevron pattern): `Icon`'s SymbolView
            pays a per-instance font load + second commit for every row
            mount, bursting ~20 async loads into the sheet's slide-in. */}
        <RowChevron size={16} tone={disabled ? 'disabled' : 'tertiary'} />
      </View>
    </Pressable>
  );
});

/**
 * One memoized workspace-picker row (#14 BYOK half, mirroring guardrails'
 * memoized sections): primitive props plus stable `onSelect(index)` /
 * `onKeyDown(index, event)` callbacks (the ProviderRow precedent), so a
 * keystroke elsewhere in the form re-renders only the rows whose selection
 * actually changed instead of the whole unbounded roster. The row writes
 * its host node into the parent's roving-focus ref array by index through
 * a stable register callback.
 */
const WorkspaceRow = memo(function WorkspaceRow({
  index,
  name,
  slug,
  selected,
  tabStop,
  disabled,
  showDivider,
  onRegisterRow,
  onSelect,
  onKeyDown,
}: {
  index: number;
  name: string;
  slug?: string;
  selected: boolean;
  /** Web roving tab stop (#21): the selected row (else the first visible). */
  tabStop: boolean;
  disabled: boolean;
  showDivider: boolean;
  /** Writes this row's host node into the parent's roving-focus ref array. */
  onRegisterRow: (index: number, node: View | null) => void;
  onSelect: (index: number) => void;
  onKeyDown: (index: number, event: WebKeyDownEvent) => void;
}) {
  const theme = useTheme();
  const handlePress = useCallback(() => onSelect(index), [index, onSelect]);
  const registerNode = useCallback(
    (node: View | null) => onRegisterRow(index, node),
    [index, onRegisterRow]
  );
  return (
    <Pressable
      ref={registerNode}
      disabled={disabled}
      onPress={handlePress}
      accessibilityRole="radio"
      accessibilityState={{ selected, checked: selected, disabled }}
      accessibilityLabel={slug ? `${name}, ${slug}` : name}
      accessibilityHint="Scopes this credential to the selected workspace"
      {...(Platform.OS === 'web'
        ? ({
            tabIndex: tabStop && !disabled ? 0 : -1,
            'aria-checked': selected,
            onKeyDown: (event: WebKeyDownEvent) => onKeyDown(index, event),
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
        // Selected fill (#5): selection must read by wash, not by the value
        // word+colour alone. In-flight disabled rows take no
        // selected/pressed wash (#20, the guardrails CandidateRow mirror):
        // the functional disable reached screen readers while sighted rows
        // stayed full-strength and hoverable-looking.
        selected && !disabled ? { backgroundColor: theme.colors.selectedSubtle } : null,
        !disabled && (pressed || hovered) ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused && !disabled
          ? {
              // Inset (#3): the row fills an overflow-hidden Surface, so an
              // outside outline is clipped on web; outlineOffset -2 keeps
              // the whole ring inside the surface.
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineOffset: -2,
              outlineStyle: 'solid' as const,
            }
          : null,
      ]}
    >
      {disabled ? (
        // Visual-disabled tones without the inner ListRow's accessible
        // wrapper (#20): passing `disabled` to the inner ListRow would add
        // a second accessibility stop inside this Pressable (the duplicate
        // stop the #18 comment below already guards against). This mirrors
        // the ListRow layout with every text/icon slot in the disabled
        // tone, divider included.
        <View
          style={[
            {
              flexDirection: 'row',
              alignItems: 'center',
              minHeight: 56,
              paddingVertical: theme.spacing.md,
              paddingHorizontal: theme.spacing.lg,
              gap: theme.spacing.md,
            },
            showDivider
              ? { borderTopWidth: theme.hairline, borderTopColor: theme.colors.border }
              : undefined,
          ]}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text variant="body" tone="disabled" numberOfLines={2}>
              {name}
            </Text>
            {slug ? (
              <Text
                variant="caption"
                tone="disabled"
                numberOfLines={2}
                style={{ marginTop: theme.spacing.xxs }}
              >
                {slug}
              </Text>
            ) : null}
          </View>
          <View style={{ alignItems: 'flex-end', flexShrink: 1, minWidth: 0, maxWidth: '45%' }}>
            <Text variant="callout" tone="disabled" tabular numberOfLines={2}>
              {selected ? 'Selected' : 'Select'}
            </Text>
          </View>
          {selected ? (
            <RowCheck size={16} tone="disabled" />
          ) : (
            <View style={{ width: 16, height: 16 }} accessibilityElementsHidden />
          )}
        </View>
      ) : (
        <ListRow
          title={name}
          subtitle={slug}
          value={selected ? 'Selected' : 'Select'}
          valueTone={selected ? 'accent' : 'secondary'}
          // Reserved trailing slot (#4): always render the 16pt slot so
          // ticking a row does not insert icon+gap and shove the value/title.
          // No inner accessibilityLabel (#18): the outer Pressable is the
          // radio (label + checked state + hint); a labelled inner row was a
          // second, duplicate stop per row.
          trailing={
            selected ? (
              <RowCheck size={16} tone="accent" />
            ) : (
              <View style={{ width: 16, height: 16 }} accessibilityElementsHidden />
            )
          }
          style={
            showDivider
              ? { borderTopWidth: theme.hairline, borderTopColor: theme.colors.border }
              : undefined
          }
        />
      )}
    </Pressable>
  );
});

/**
 * The workspace radiogroup as one memoised subcomponent (#9 BYOK half): the
 * slice and every callback arrive stable (the slice is memoized on the roster
 * + capped count, the select/keydown handlers on the slice + pending flag),
 * so a secret/name keystroke in `CreateByokSheet` — which rebuilds the sheet
 * body around this group — no longer reconciles every workspace row: the
 * group bails out whole unless the selection, tab stop, roster slice or
 * disabled state actually changed. The Show-more footer rides along (stable
 * `onShowMore`, primitive counts): below the window cap it pages, at the cap
 * it names the remainder instead of mounting it.
 */
const WorkspacePicker = memo(function WorkspacePicker({
  visibleWorkspaces,
  selectedWorkspaceId,
  disabled,
  totalCount,
  visibleCount,
  onRegisterRow,
  onSelect,
  onKeyDown,
  onShowMore,
}: {
  visibleWorkspaces: { id: string; name: string; slug?: string | null }[];
  selectedWorkspaceId: string | null;
  disabled: boolean;
  /** Full roster size (the slice may be a capped prefix of it). */
  totalCount: number;
  /** The capped visible count the slice was taken at. */
  visibleCount: number;
  onRegisterRow: (index: number, node: View | null) => void;
  onSelect: (index: number) => void;
  onKeyDown: (index: number, event: WebKeyDownEvent) => void;
  onShowMore: () => void;
}) {
  const theme = useTheme();
  // The one web tab stop: the selected row when it is inside the slice,
  // else the first visible row (a selection paged beyond the cap must not
  // leave the radiogroup with no tab stop at all).
  const tabStopIndex = Math.max(
    0,
    Math.min(
      visibleWorkspaces.findIndex((row) => row.id === selectedWorkspaceId),
      Math.max(0, visibleWorkspaces.length - 1)
    )
  );
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel="Workspace"
        style={{ marginTop: theme.spacing.sm }}
      >
        <Surface
          level="sunken"
          bordered
          style={{ borderColor: theme.colors.borderStrong, overflow: 'hidden' }}
        >
          {visibleWorkspaces.map((workspace, index) => (
            <WorkspaceRow
              key={workspace.id}
              index={index}
              name={workspace.name}
              slug={workspace.slug ?? undefined}
              selected={selectedWorkspaceId === workspace.id}
              tabStop={index === tabStopIndex}
              disabled={disabled}
              showDivider={index > 0}
              onRegisterRow={onRegisterRow}
              onSelect={onSelect}
              onKeyDown={onKeyDown}
            />
          ))}
        </Surface>
      </View>
      {totalCount > visibleCount ? (
        visibleCount < WORKSPACE_WINDOW_CAP ? (
          <Button
            label={`Show more workspaces (${totalCount - visibleCount} more)`}
            variant="ghost"
            size="sm"
            onPress={onShowMore}
            style={{ alignSelf: 'flex-start' }}
            accessibilityHint="Shows more workspaces in this picker"
          />
        ) : (
          <Text variant="caption" tone="tertiary">
            {totalCount - visibleCount} more — refine search.
          </Text>
        )
      ) : null}
    </View>
  );
});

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
  returnFocus,
}: {
  visible: boolean;
  onClose: () => void;
  /** Fired on create success so the screen can reconcile pagination state. */
  onCreated?: () => void;
  /**
   * Where accessibility focus returns when the sheet finishes dismissing:
   * the screen's "Add a credential" invoker button, held by the screen
   * (#0 — the old onDismiss title-focus dropped VoiceOver at the title
   * instead of back on the control the user pressed).
   */
  returnFocus?: { ref: React.RefObject<unknown>; label?: string };
}) {
  const { say } = useByokAnnounce();
  const theme = useTheme();
  const tier = useCredentialTier();
  const create = useCreateByokCredential(tier);
  const providers = useProviders(visible);
  const workspaces = useWorkspaces(tier, visible);

  const [step, setStep] = useState<'provider' | 'form'>('provider');
  const [search, setSearch] = useState('');
  const [form, setForm] = useState<CreateState>(EMPTY_CREATE);

  // Screen-capture protection while the provider key is revealed, through
  // the shared ref-counted guard (`lib/screenCapture`, the Connect
  // precedent): the platform flag is device-wide, so a direct
  // prevent/allow here could clear protection under another surface still
  // holding it (a stacked reveal, a money-route hold). `toggleReveal` is
  // the sole owner — it acquires BEFORE flipping reveal on (so no plaintext
  // frame paints first) and releases on reveal-off; the keystroke/provider
  // paths that force reveal off release through the same helper, and the
  // unmount cleanup releases whatever is still held. The release is
  // requested synchronously (the guard counts synchronously), so an
  // unmount or re-hide during the in-flight engage releases the moment it
  // lands instead of stranding FLAG_SECURE or setting state unmounted.
  const mountedRef = useRef(true);
  const captureRequestedRef = useRef(false);
  const captureReleaseRef = useRef<(() => void) | null>(null);
  const revealInFlightRef = useRef(false);
  const releaseCaptureProtection = useCallback(() => {
    captureRequestedRef.current = false;
    captureReleaseRef.current?.();
    captureReleaseRef.current = null;
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      captureRequestedRef.current = false;
      captureReleaseRef.current?.();
      captureReleaseRef.current = null;
    };
  }, []);
  // Reveal focus/caret restore (#0): the Sheet's secure gate blanks the
  // body while protection engages, then remounts the Modal — the secret
  // TextInput is recreated and keyboard focus + caret die with the old
  // instance. `toggleReveal` snapshots focus/selection before flipping;
  // the effect after the reveal commit re-focuses the new instance once it
  // exists (the gate means the first commit(s) after flipping on have no
  // input mounted yet, so the pending snapshot retries per commit and
  // clears only when it lands). `secretFocusedRef` tracks focus through
  // TextField's onFocus/onBlur; the blur snapshot covers web, where
  // tapping the eye button blurs the input just before the toggle fires.
  const secretFocusedRef = useRef(false);
  // Live caret, tracked from every `onSelectionChange` the secret field
  // reports — the snapshot `toggleReveal` freezes before the remount.
  const secretLiveSelectionRef = useRef<InputSelection | null>(null);
  const secretBlurSnapshotRef = useRef<{ at: number; selection: InputSelection | null } | null>(
    null
  );
  const revealRestoreRef = useRef<{ selection: InputSelection | null; forReveal: boolean } | null>(
    null
  );
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // The step the discard confirmation was opened from, so "Keep editing"
  // returns there instead of wherever a stray back press landed (#25).
  const confirmStepRef = useRef<'provider' | 'form'>('provider');
  // See Connect: reveal still flips when capture protection cannot engage,
  // but the secret field's hint then says protection is unavailable.
  const [captureBlocked, setCaptureBlocked] = useState(false);
  // The workspace-scope error is shown only after a submit attempt (#4): the
  // instant the Workspace scope is picked there is a list to pick from, not
  // yet an error, and a bare danger caption under the list said nothing to a
  // screen-reader user about why Add credential would not go through.
  const [submitAttempted, setSubmitAttempted] = useState(false);
  // A pasted blob longer than any real key (#26), detected at the state
  // layer because RN's maxLength truncation would hide the true length.
  const [secretTooLong, setSecretTooLong] = useState(false);
  // Focus management (#24): step/confirm transitions unmount the pressed
  // control, dropping web/SR focus to the body. `pendingFocusRef` names the
  // region to land on once the new step has mounted (refs are set after
  // commit, so focusing synchronously in the handler would miss).
  const searchInputRef = useRef<any>(null);
  const secretInputRef = useRef<any>(null);
  // The reveal-restore landing (#0, see the refs above): runs after the
  // reveal commit the snapshot was taken for (during the capture-guard
  // await the old input is still mounted, and restoring into it would
  // clear the snapshot before the remount it exists to survive). The
  // Sheet secure gate then blanks the body for a few frames — no input
  // mounted yet — and the gate opening is Sheet-internal state, so this
  // component does not re-render when it lands: poll on a short timer
  // (bounded, and only while a snapshot is pending) until the recreated
  // input exists, then refocus it and reapply the caret.
  const revealRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealRetryCountRef = useRef(0);
  // The retry timer reaches the latest attempt through a ref: the callback
  // cannot name itself (lint), and the timer must call the closure over
  // the *current* `form.reveal`, not the one that scheduled it.
  const attemptRevealRestoreRef = useRef<(() => void) | null>(null);
  const attemptRevealRestore = useCallback(() => {
    const pending = revealRestoreRef.current;
    if (!pending || pending.forReveal !== form.reveal) return;
    const input = secretInputRef.current;
    if (!input) {
      if (revealRetryCountRef.current >= 100) return;
      revealRetryCountRef.current += 1;
      revealRetryTimerRef.current = setTimeout(() => attemptRevealRestoreRef.current?.(), 50);
      return;
    }
    revealRestoreRef.current = null;
    revealRetryCountRef.current = 0;
    // Real keyboard/DOM focus first, then the accessibility move: on iOS
    // `input.focus()` raises the keyboard but assistive focus needs its
    // own hop (the `focusAccessibilityNode` contract); the web branch of
    // that helper is a second idempotent `.focus()`.
    if (typeof input.focus === 'function') input.focus();
    focusAccessibilityNode(input);
    if (pending.selection) applyInputSelection(input, pending.selection);
  }, [form.reveal]);
  useEffect(() => {
    attemptRevealRestoreRef.current = attemptRevealRestore;
  }, [attemptRevealRestore]);
  useEffect(() => {
    attemptRevealRestore();
  }, [attemptRevealRestore]);
  useEffect(
    () => () => {
      if (revealRetryTimerRef.current) clearTimeout(revealRetryTimerRef.current);
    },
    []
  );
  const confirmHeadingRef = useRef<View>(null);
  const pendingFocusRef = useRef<'secret' | 'search' | 'confirm' | null>(null);
  // Mirror of the secret for the unmount cleanup (#25): an epoch remount
  // swaps this sheet for the NoKey gate without any exit path running, so
  // the pasted key would otherwise stay in the system clipboard forever.
  const secretRef = useRef('');
  // The first value actually pasted into this sheet (#17): the system
  // clipboard holds it until submit/discard clears it, even after the user
  // edits the field to a corrected value — the submitted secret alone can
  // then never match (and clear) what the clipboard still contains.
  const firstPastedSecretRef = useRef('');
  // Sequence for the async paste confirmation below: a stale secretRef
  // cannot arbitrate it (its effect may not have committed when the
  // clipboard read resolves), so each paste-shaped change supersedes the
  // previous confirmation attempt by token instead.
  const pasteConfirmTokenRef = useRef(0);
  useEffect(() => {
    secretRef.current = form.secret;
  }, [form.secret]);
  useEffect(
    () => () => {
      void clearPastedSecretFromClipboard(secretRef.current, firstPastedSecretRef.current);
    },
    []
  );
  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    focusAccessibilityNode(
      target === 'secret'
        ? secretInputRef.current
        : target === 'search'
          ? searchInputRef.current
          : confirmHeadingRef.current
    );
  }, [step, confirmDiscard]);
  const focusSearchInput = useCallback(() => {
    focusAccessibilityNode(searchInputRef.current);
  }, []);

  const providerNames = useProviderNames(visible);

  const [providerVisibleCount, setProviderVisibleCount] = useState(PROVIDER_PAGE_SIZE);
  // Same initial cap for the create sheet's workspace step (#14 BYOK half):
  // an account roster can run to dozens of workspaces, and mapping them all
  // non-virtualized inside the sheet remounted every row per form keystroke.
  const [workspaceVisibleCount, setWorkspaceVisibleCount] = useState(PROVIDER_PAGE_SIZE);
  // Workspace search (#3): the picker is window-capped, so without a search
  // over the full roster every workspace past the cap is unreachable.
  const [workspaceSearch, setWorkspaceSearch] = useState('');

  // Sorted once per catalogue fetch (#12): `localeCompare` over the whole
  // catalogue is the slowest comparator we have, and it does not depend on
  // the search text — sorting inside the filter memo re-sorted on every
  // keystroke, landing the cost directly in typing latency on low-end
  // Android. The filter memo then only filters the pre-sorted list.
  const sortedProviders = useMemo(
    () =>
      [...(providers.data ?? [])].sort((a, b) =>
        (a.name ?? a.slug).localeCompare(b.name ?? b.slug)
      ),
    [providers.data]
  );
  const filteredProviders = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (needle === '') return sortedProviders;
    return sortedProviders.filter(
      (provider) =>
        provider.slug.toLowerCase().includes(needle) ||
        (provider.name ?? '').toLowerCase().includes(needle)
    );
  }, [sortedProviders, search]);

  // Memoized slice + a ref mirror (the guardrails `visibleCandidatesRef`
  // pattern): the index handlers below read the slice through the ref, so
  // their identity stays stable across search keystrokes and the memoized
  // ProviderRows actually bail out instead of reconciling ~20 rows per key.
  const cappedProviderVisibleCount = Math.min(providerVisibleCount, PROVIDER_WINDOW_CAP);
  const visibleProviders = useMemo(
    () => filteredProviders.slice(0, cappedProviderVisibleCount),
    [filteredProviders, cappedProviderVisibleCount]
  );
  const visibleProvidersRef = useRef(visibleProviders);
  useEffect(() => {
    visibleProvidersRef.current = visibleProviders;
  }, [visibleProviders]);

  // Announce the settled filter count (a11y-platform#9), mirroring models:
  // only while a search is applied on the provider step, only once per
  // distinct count, re-armed when the search clears so searching the same
  // term again announces again. The full catalogue count on load is not
  // news, and the form step's retained search is not a filter anyone is
  // looking at any more.
  const providerFiltering = search.trim() !== '';
  const providerCountLine =
    providers.data !== undefined && providerFiltering
      ? filteredProviders.length === 1
        ? `1 of ${providers.data.length} providers matches`
        : `${filteredProviders.length} of ${providers.data.length} providers match`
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
      say(providerCountLine);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [providerCountLine, step, say]);

  const reset = useCallback(() => {
    setStep('provider');
    setSearch('');
    setForm(EMPTY_CREATE);
    setConfirmDiscard(false);
    setSubmitAttempted(false);
    setSecretTooLong(false);
    // Restore the picker cap on every close (#15): the sheet stays mounted
    // for the screen's lifetime, so a paged-up count otherwise reopens on
    // the whole catalogue.
    setProviderVisibleCount(PROVIDER_PAGE_SIZE);
    setWorkspaceVisibleCount(PROVIDER_PAGE_SIZE);
    setWorkspaceSearch('');
    firstPastedSecretRef.current = '';
    // The form reset forces reveal off (EMPTY_CREATE): drop the capture
    // hold with it instead of stranding FLAG_SECURE until unmount.
    releaseCaptureProtection();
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
  }, [create, releaseCaptureProtection]);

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
    // A discarded pasted key must not linger on the clipboard (#30) — nor
    // the pre-edit paste it still actually holds after a correction (#17).
    void clearPastedSecretFromClipboard(form.secret, firstPastedSecretRef.current);
    reset();
    onClose();
  }, [form.secret, onClose, reset]);

  const handleClose = useCallback(() => {
    // Same rule as the account-key sheet: a create in flight cannot be
    // abandoned, because the server-side credential would exist with nobody
    // holding a copy of its name in this app.
    if (create.isPending) return;
    // Scrim, X and Cancel all land here. A typed provider key is painful to
    // re-acquire, so a dirty close confirms first instead of silently
    // discarding it.
    if (isDirty) {
      confirmStepRef.current = step;
      pendingFocusRef.current = 'confirm';
      setConfirmDiscard(true);
      say('Confirm discarding this credential?');
      return;
    }
    forceClose();
  }, [create.isPending, forceClose, isDirty, say, step]);

  /**
   * Hardware/predictive back (Sheet's `onBackRequest`, distinct from the
   * scrim/X close above): on the form step it steps back to the provider
   * picker with the typed form retained; on the picker step it closes —
   * through the same discard confirmation when the retained form is dirty.
   */
  const handleBackRequest = useCallback(() => {
    if (create.isPending) return;
    // A hardware back while the discard confirmation is open must not step
    // the body underneath it (#25): swallow the press, leaving the
    // confirmation over the step it was opened from.
    if (confirmDiscard) {
      // Swallowing the press is correct (the form must not step underneath
      // the confirmation), but silence reads as a hung sheet (#16): say
      // what has to happen next, mirroring the X button and guardrails.
      say('Choose Keep editing or Discard changes');
      return;
    }
    if (step === 'form') {
      pendingFocusRef.current = 'search';
      setStep('provider');
      say('Provider picker');
      return;
    }
    handleClose();
  }, [create.isPending, handleClose, say, step, confirmDiscard]);

  // While a create is in flight the user cannot step back to the picker or
  // pick a different provider: the create error renders only on the form
  // step (stepping back would hide it), and picking another provider would
  // retain the typed secret — a retry would then send the first provider's
  // key to the second provider.
  const chooseProvider = useCallback(
    (slug: string) => {
      if (create.isPending) return;
      // A secret typed for one provider must never submit under another
      // (#19): picking a different provider drops the typed secret (and its
      // clipboard copy, #30); re-picking the same provider keeps it.
      if (slug !== form.provider && form.secret !== '') {
        void clearPastedSecretFromClipboard(form.secret, firstPastedSecretRef.current);
        firstPastedSecretRef.current = '';
        releaseCaptureProtection();
        setForm((current) => ({ ...current, provider: slug, secret: '', reveal: false }));
        setCaptureBlocked(false);
        setSecretTooLong(false);
      } else {
        setForm((current) => ({ ...current, provider: slug }));
      }
      pendingFocusRef.current = 'secret';
      setStep('form');
      say('Credential form');
    },
    [create.isPending, form.provider, form.secret, say, releaseCaptureProtection]
  );

  const backToProviders = useCallback(() => {
    if (create.isPending) return;
    pendingFocusRef.current = 'search';
    setStep('provider');
    say('Provider picker');
  }, [create.isPending, say]);

  const setSecret = useCallback(
    (secret: string) => {
      const previous = secretRef.current;
      // Bound at the state layer (#26): store only the first
      // SECRET_MAX_LENGTH chars and flag the overflow, so the error can fire
      // and submit stays blocked — RN maxLength truncation alone would make
      // the original length undetectable.
      const tooLong = secret.length > SECRET_MAX_LENGTH;
      const next = tooLong ? secret.slice(0, SECRET_MAX_LENGTH) : secret;
      setSecretTooLong(tooLong);
      // Typing masks a revealed key at once (below): release the capture
      // hold in the same beat instead of stranding it until the next toggle.
      releaseCaptureProtection();
      setForm((current) => ({ ...current, secret: next, reveal: false }));
      setCaptureBlocked(false);
      // Register a pasted secret for clipboard auto-clear/wipe coverage at
      // paste time (#25), not only on exit paths an epoch remount can skip.
      // The signal is a replacement-shaped change (#20): the trimmed value
      // changed, it is not a single-char append to the previous value
      // (typing), and it is not a pure deletion (previous starts with next
      // — registering a truncated secret there could wipe an unrelated
      // clipboard). The canonical correction — wrong key pasted, select
      // all, paste the right key of equal or shorter length — is a
      // replacement with delta ≤ 1 and must register; the old
      // growth->1 test missed exactly that, leaving the correct key
      // pasteable indefinitely. `rememberCopiedSecretSecondary` replaces a
      // stale secondary entry and never clobbers a live primary.
      const trimmed = next.trim();
      const isSingleCharAppend = next.length === previous.length + 1 && next.startsWith(previous);
      const isPureDeletion = previous.startsWith(next);
      if (trimmed && trimmed !== previous.trim() && !isSingleCharAppend && !isPureDeletion) {
        // Slot-free registration first (#17): a paste into a free slot is
        // covered synchronously; an edit of an already-registered paste
        // must NOT displace it — the clipboard still holds the first-pasted
        // value, and registering the edited value over it would orphan
        // that paste forever (the wipe would then compare the wrong secret
        // and falsely report the clipboard cleared). A genuine re-paste is
        // confirmed asynchronously against the clipboard itself below,
        // which is the only thing that can tell the two apart.
        if (rememberCopiedSecretIfSlotFree(trimmed)) firstPastedSecretRef.current = trimmed;
        pasteConfirmTokenRef.current += 1;
        const confirmToken = pasteConfirmTokenRef.current;
        void (async () => {
          try {
            const current = (await Clipboard.getStringAsync()).trim();
            if (pasteConfirmTokenRef.current !== confirmToken) return;
            if (current === trimmed) {
              // The clipboard really holds this new value: a genuine
              // (re-)paste, so it becomes the registered/first-pasted
              // secret. An edit-after-paste reads back the PREVIOUS value
              // here and leaves the first paste's registration untouched.
              rememberCopiedSecretSecondary(trimmed);
              firstPastedSecretRef.current = trimmed;
              return;
            }
            // The clipboard content is not the field value in two genuine
            // paste shapes — register the ACTUAL clipboard content, which
            // is what the sweep/wipe equality compares and what
            // `clearPastedSecretFromClipboard` must blank:
            //  - truncation: an oversized paste was cut to the first
            //    SECRET_MAX_LENGTH chars at the state layer, so the field
            //    is a prefix of the clipboard blob;
            //  - segment paste: a key segment pasted into a non-empty
            //    field (typed prefix + pasted suffix), so the clipboard
            //    string is exactly the inserted text — removing its first
            //    occurrence from the new field value reproduces the
            //    previous field value.
            // Clearing stays exact-match-only (in `clearPasted…`): mere
            // containment must never blank content the user copied since.
            const isTruncatedPaste =
              tooLong && current.length > trimmed.length && current.startsWith(trimmed);
            const isSegmentPaste =
              current !== '' &&
              trimmed.includes(current) &&
              trimmed.replace(current, '') === previous.trim();
            if (isTruncatedPaste || isSegmentPaste) {
              rememberCopiedSecretSecondary(current);
              firstPastedSecretRef.current = current;
            }
          } catch {
            // The synchronous slot-free registration above stands.
          }
        })();
      }
    },
    [releaseCaptureProtection]
  );

  const toggleReveal = useCallback(async () => {
    if (revealInFlightRef.current) return;
    const next = !form.reveal;
    // Focus/caret snapshot before anything flips (#0): the secure remount
    // below recreates the secret input, so whatever is captured here is
    // what the post-commit restore effect reapplies. A blur moments ago
    // (web: tapping the eye blurs first) still counts — the field was
    // live when the gesture started.
    const input = secretInputRef.current;
    const inputFocused =
      secretFocusedRef.current ||
      (input && typeof input.isFocused === 'function' ? input.isFocused() : false);
    const blurSnap = secretBlurSnapshotRef.current;
    const blurredJustNow = blurSnap !== null && Date.now() - blurSnap.at < 1500;
    // Snapshot unconditionally (#13): a screen-reader user activates the
    // eye button with AT focus on the button itself, never having focused
    // the field or blurred it — gating on field focus lost their place
    // entirely when the secure remount recreated the button. Only the
    // caret is conditional: without field focus there is no live caret to
    // restore, and inventing one from a stale snapshot would be wrong.
    revealRestoreRef.current = {
      selection:
        inputFocused || blurredJustNow
          ? (secretLiveSelectionRef.current ??
            readInputSelection(input) ??
            blurSnap?.selection ??
            null)
          : null,
      forReveal: next,
    };
    revealRetryCountRef.current = 0;
    revealInFlightRef.current = true;
    let captureGap = false;
    try {
      if (next) {
        // Turning reveal ON: engage protection first, flip after.
        captureRequestedRef.current = true;
        try {
          const release = await acquireScreenCaptureProtection();
          if (!mountedRef.current || !captureRequestedRef.current) {
            release();
            return;
          }
          captureReleaseRef.current = release;
          // A resolve is not proof of full protection (#18/#24, the
          // screenCapture contract): web resolves a noop and an iOS
          // app-switcher failure resolves blur-only-missing, so consult
          // the gap check exactly as Connect does.
          captureGap = hasCaptureProtectionGap();
          setCaptureBlocked(captureGap);
        } catch {
          // Still flip: protection unavailable must not hide the user's own key.
          if (!mountedRef.current) return;
          // Mirror the resolve guard (#18): if the user typed (masking and
          // releasing), closed, or reset during the await, flipping here
          // would re-expose the just-masked secret under a stale flag.
          if (!captureRequestedRef.current) {
            setCaptureBlocked(false);
            return;
          }
          captureGap = true;
          setCaptureBlocked(true);
        }
      } else {
        // Turning OFF releases the hold; masking paints with the flip.
        releaseCaptureProtection();
        setCaptureBlocked(false);
      }
      if (!mountedRef.current) return;
      setForm((current) => ({ ...current, reveal: next }));
      say(
        next
          ? captureGap
            ? 'Provider key shown. Screen-capture protection is unavailable on this device, so the key can be captured while it is shown.'
            : 'Provider key shown'
          : 'Provider key hidden'
      );
    } finally {
      revealInFlightRef.current = false;
    }
  }, [form.reveal, releaseCaptureProtection, say]);

  const trimmedSecret = form.secret.trim();
  const secretError = secretTooLong
    ? 'That is too long to be a provider key — paste only the key itself.'
    : form.secret.length > 0 && trimmedSecret === ''
      ? 'A key cannot be only whitespace.'
      : null;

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
  // Cached roster + failed refetch (#18): names still render, so this is a
  // PartialNotice, not the blocking ErrorState the uncached case gets.
  const workspacesFailedCached = workspaces.isError && workspaceRows !== undefined;
  const loadedEmptyWorkspaces = workspaceRows !== undefined && workspaceRows.length === 0;
  // A picked workspace deleted from the roster while the sheet is open
  // (#8): the id is dead and must not submit.
  const workspaceGone =
    form.workspaceId !== null &&
    workspaceRows !== undefined &&
    !workspaceRows.some((workspace) => workspace.id === form.workspaceId);
  // With a settled empty roster there is no workspace scope to pick: the
  // credential is always global (#8), never an impossible instruction.
  const effectiveScope = loadedEmptyWorkspaces ? 'global' : form.scope;
  // Only a workspace-scoped submit needs the roster (#18): the default
  // global scope sends no workspace_id, so a failing /workspaces read must
  // not permanently disable "Add credential" for it.
  const scopeBlocked = effectiveScope === 'workspace' && (workspacesPending || workspacesFailed);
  // The workspace step's initial slice (#14 BYOK half): the provider
  // picker's page-size cap + Show-more, instead of mounting the whole
  // roster non-virtualized. A prefix slice, so visible indices are the
  // roster indices the keyboard handler already speaks in.
  // The slice is capped at the window (#9): even a stale/unclamped count
  // can never mount more than WORKSPACE_WINDOW_CAP rows (the guardrails
  // `cappedVisibleCount` shape); the tab-stop derivation lives in
  // `WorkspacePicker`, which owns the radiogroup.
  // Search filters the FULL roster before slicing (#3): the window cap
  // bounds mounted rows, but a workspace past the cap must still be
  // reachable — by name/slug here, never by an impossible "refine search"
  // with no search field. The slice stays a prefix of the filtered list,
  // so visible indices remain the indices the keyboard handler speaks in.
  const filteredWorkspaceRows = useMemo(() => {
    const rows = workspaceRows ?? [];
    const needle = workspaceSearch.trim().toLowerCase();
    if (needle === '') return rows;
    return rows.filter(
      (workspace) =>
        workspace.name.toLowerCase().includes(needle) ||
        (workspace.slug ?? '').toLowerCase().includes(needle)
    );
  }, [workspaceRows, workspaceSearch]);
  const cappedWorkspaceVisibleCount = Math.min(
    workspaceVisibleCount,
    WORKSPACE_WINDOW_CAP,
    Math.max(filteredWorkspaceRows.length, PROVIDER_PAGE_SIZE)
  );
  const visibleWorkspaces = useMemo(
    () => filteredWorkspaceRows.slice(0, cappedWorkspaceVisibleCount),
    [filteredWorkspaceRows, cappedWorkspaceVisibleCount]
  );
  const showMoreWorkspaces = useCallback(() => {
    setWorkspaceVisibleCount((count) => Math.min(count + PROVIDER_PAGE_SIZE, WORKSPACE_WINDOW_CAP));
  }, []);
  // Stable behaviour-flag setters (#14 BYOK half): inline ToggleRow lambdas
  // rebuilt every row on every keystroke in the sheet.
  const setIsFallback = useCallback((isFallback: boolean) => {
    setForm((current) => ({ ...current, isFallback }));
  }, []);
  const setIsRequired = useCallback((isRequired: boolean) => {
    setForm((current) => ({ ...current, isRequired }));
  }, []);
  const setIsByokOnly = useCallback((isByokOnly: boolean) => {
    setForm((current) => ({ ...current, isByokOnly }));
  }, []);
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
  // The Workspace segment is unavailable while the roster is pending,
  // failed, unreachable offline, or settled-empty — one flag, memoized
  // options, instead of rebuilding (and re-keying) the options array on
  // every form keystroke.
  const workspaceOptionBlocked =
    workspacesPending || workspacesFailed || workspacesOfflinePending || loadedEmptyWorkspaces;
  const scopeOptions = useMemo(
    () =>
      SCOPE_OPTIONS.map((option) =>
        option.value === 'workspace' && workspaceOptionBlocked
          ? {
              ...option,
              disabled: true,
              // Loaded-empty (#8): the Workspace choice does not exist on
              // this account — never an impossible pick.
              disabledReason: loadedEmptyWorkspaces
                ? 'This account has no workspaces'
                : 'Workspaces have not loaded yet',
            }
          : option
      ),
    [workspaceOptionBlocked, loadedEmptyWorkspaces]
  );

  const createError = create.error ? (create.error as ApiError) : null;
  const selectedProvider = form.provider
    ? (providers.data ?? []).find((provider) => provider.slug === form.provider)
    : undefined;
  // A provider delisted from the catalogue while the sheet is open (#8):
  // the picked slug no longer exists and must not submit.
  const providerGone =
    form.provider != null && providers.data !== undefined && selectedProvider === undefined;
  // Ambiguous create failure (#19): the request may have landed, so Add
  // stays disabled until the sheet is closed/reopened (reset clears the
  // error) — a warning alone left the duplicate-minting retry one tap away.
  const ambiguousCreateError =
    createError && isAmbiguousCreateFailure(createError) ? createError : null;
  // Server-named Retry-After (#20/#10): the sheets omit ErrorState's own
  // retry button, so the wait must gate the real submit. One timeout at
  // the remaining wait (chunked at 60s so a far deadline still re-arms if
  // the error changes), re-armed on error change — the sheet re-renders
  // once at expiry instead of ticking every second for the whole wait.
  const [retryWaitNow, setRetryWaitNow] = useState(() => Date.now());
  // Between timer fires `retryWaitNow` is stale (mount time), so this
  // render-derived remaining can overstate the wait — but only ever
  // overstate, so `retryWaiting` stays correctly true until the timer
  // below (which arms on a fresh `Date.now()` reading) fires and re-stamps.
  const retryRemainingMs = createError ? retryAfterRemainingMs(createError, retryWaitNow) : 0;
  const retryWaiting = retryRemainingMs > 0;
  useEffect(() => {
    if (!createError) return;
    const freshRemainingMs = retryAfterRemainingMs(createError, Date.now());
    if (freshRemainingMs <= 0) return;
    const id = setTimeout(() => setRetryWaitNow(Date.now()), Math.min(freshRemainingMs, 60_000));
    return () => clearTimeout(id);
  }, [createError, retryWaitNow]);

  const canSubmit =
    form.provider != null &&
    !providerGone &&
    trimmedSecret.length > 0 &&
    !secretTooLong &&
    !create.isPending &&
    !scopeBlocked &&
    !ambiguousCreateError &&
    !retryWaiting;
  const needsWorkspace =
    effectiveScope === 'workspace' && (form.workspaceId == null || workspaceGone);
  // Deferred until a submit attempt (#4): picking the Workspace scope is not
  // yet an error — the picker below it is right there to use — so the message
  // appears only once Add credential has been pressed without a pick.
  const workspaceError =
    needsWorkspace && submitAttempted ? 'Choose the workspace this credential is scoped to.' : null;

  // Workspace row hosts (declared here, above `handleCreate`, so the
  // workspace-required submit can land focus on the radiogroup tab stop).
  const workspaceRowRefs = useRef<(View | null)[]>([]);
  const registerWorkspaceRow = useCallback((index: number, node: View | null) => {
    workspaceRowRefs.current[index] = node;
  }, []);

  const handleCreate = useCallback(() => {
    if (needsWorkspace) {
      // Add credential stays pressable in exactly this state (the button's
      // disabled no longer includes `needsWorkspace`) so the attempt can say
      // — out loud, and as an alert next to the scope heading — why nothing
      // was sent, instead of a silent disabled button. Focus lands on the
      // radiogroup tab stop (the picked row when in the slice, else the
      // first visible row — the rows are already mounted in this state) so
      // a keyboard/SR user does not reverse-traverse the whole form from
      // the Add button at the bottom after being told to use that control.
      setSubmitAttempted(true);
      const tabStopIndex = Math.max(
        0,
        visibleWorkspaces.findIndex((workspace) => workspace.id === form.workspaceId)
      );
      focusAccessibilityNode(workspaceRowRefs.current[tabStopIndex] ?? workspaceRowRefs.current[0]);
      say('Choose the workspace this credential is scoped to.');
      return;
    }
    if (!canSubmit || !form.provider) return;
    void clearPastedSecretFromClipboard(trimmedSecret, firstPastedSecretRef.current);
    create.mutate(
      {
        provider: form.provider,
        key: trimmedSecret,
        name: form.name.trim() || undefined,
        workspace_id:
          effectiveScope === 'workspace' && !workspaceGone
            ? (form.workspaceId ?? undefined)
            : undefined,
        is_fallback: form.isFallback,
        is_required: form.isRequired,
        is_byok_only: form.isByokOnly,
      },
      {
        onSuccess: () => {
          void haptics.success();
          say('Credential added');
          onCreated?.();
          reset();
          onClose();
        },
        onError: (err) => {
          // Ambiguous failure (#19): the credential may already exist.
          // Announce it like the Keys sheet, and `canSubmit` above now
          // disables Add until the sheet is closed/reopened.
          if (isAmbiguousCreateFailure(err as ApiError)) {
            say(
              'This credential may already have been created. Close this sheet and check the credential list before adding another.'
            );
          }
        },
      }
    );
  }, [
    canSubmit,
    create,
    effectiveScope,
    form,
    needsWorkspace,
    onClose,
    onCreated,
    reset,
    say,
    trimmedSecret,
    visibleWorkspaces,
    workspaceGone,
  ]);

  const ambiguousNotice = ambiguousCreateError ? (
    <Notice
      tone="danger"
      alert
      title="This credential may already have been created"
      body="The request failed ambiguously, so a live credential with this key may already exist even though its response was lost. Close this sheet and check the credential list before adding another — adding the same provider key again can put two credentials in the try order for one key."
    />
  ) : null;

  // Provider picker roving tabindex (#15, WorkspaceRow precedent): one tab
  // stop among the mounted rows (the picked provider when it is in the
  // slice, else the first row); arrows/Home/End MOVE FOCUS only — picking
  // never happens on a navigation key, unlike the workspace radios where
  // arrows select — and Space activates the focused row by hand (RNW only
  // activates Space on role=button from the keyboard for some roles), as
  // does the native Enter press.
  const providerRowRefs = useRef<(View | null)[]>([]);
  const registerProviderRow = useCallback((index: number, node: View | null) => {
    providerRowRefs.current[index] = node;
  }, []);
  // Index handlers read the slice through `visibleProvidersRef` (above), so
  // their identity does not churn per search keystroke — the memoized
  // ProviderRows keep their bail-out (guardrails' candidate-row pattern).
  const selectProviderAt = useCallback(
    (index: number) => {
      const provider = visibleProvidersRef.current[index];
      if (!provider) return;
      chooseProvider(provider.slug);
    },
    [chooseProvider]
  );
  const onProviderKeyDown = useCallback(
    (index: number, event: WebKeyDownEvent): void => {
      if (event.repeat || create.isPending) return;
      const count = visibleProvidersRef.current.length;
      if (count === 0) return;
      const move = (target: number) => {
        event.preventDefault?.();
        const next = ((target % count) + count) % count;
        focusAccessibilityNode(providerRowRefs.current[next]);
      };
      if (event.key === ' ') {
        event.preventDefault?.();
        selectProviderAt(index);
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        move(index + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        move(index - 1);
      } else if (event.key === 'Home') {
        move(0);
      } else if (event.key === 'End') {
        move(count - 1);
      }
    },
    [create.isPending, selectProviderAt]
  );
  const providerTabStopIndex = Math.max(
    0,
    Math.min(
      visibleProviders.findIndex((provider) => provider.slug === form.provider),
      Math.max(0, visibleProviders.length - 1)
    )
  );

  // Workspace radiogroup web pattern (#21, Segmented precedent): one roving
  // tab stop (selected row, else first), aria-checked, Space selects, arrows
  // move selection with wrap, Home/End jump. RNW drops accessibilityState
  // from the DOM and only activates Space on role=button, so all of it is
  // wired by hand on web. (The row refs + register callback are declared
  // above `handleCreate`, which focuses the tab-stop row on a
  // workspace-required submit.)
  const selectWorkspaceAt = useCallback(
    (index: number) => {
      const workspace = visibleWorkspaces[index];
      if (!workspace || create.isPending) return;
      void haptics.selection();
      setForm((current) => ({ ...current, workspaceId: workspace.id }));
    },
    [create.isPending, visibleWorkspaces]
  );
  const onWorkspaceKeyDown = useCallback(
    (index: number, event: WebKeyDownEvent): void => {
      if (event.repeat || create.isPending) return;
      // Bounds are the visible slice (#14): arrows wrap within what is
      // mounted, never selecting/focusing a row paged beyond Show-more.
      const count = visibleWorkspaces.length;
      if (count === 0) return;
      const move = (target: number) => {
        event.preventDefault?.();
        const next = ((target % count) + count) % count;
        selectWorkspaceAt(next);
        focusAccessibilityNode(workspaceRowRefs.current[next]);
      };
      if (event.key === ' ') {
        event.preventDefault?.();
        selectWorkspaceAt(index);
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        move(index + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        move(index - 1);
      } else if (event.key === 'Home') {
        move(0);
      } else if (event.key === 'End') {
        move(count - 1);
      }
    },
    [create.isPending, selectWorkspaceAt, visibleWorkspaces.length]
  );

  // `secure` follows the reveal: `toggleReveal` already awaits the shared
  // capture guard before flipping `form.reveal`, and the Sheet primitive
  // then remounts its Android dialog so the dialog window itself is created
  // `FLAG_SECURE` (plus app-switcher protection) — closing the gap where
  // only the activity window was protected while the plaintext dialog
  // could still be captured. Cleanup on reveal-off is idempotent in both.
  return (
    <Sheet
      visible={visible}
      testID="byok-create-sheet"
      secure={form.reveal}
      onRequestClose={handleClose}
      onBackRequest={handleBackRequest}
      onBlockedBack={() => say('Please wait — still being sent')}
      returnFocus={returnFocus}
      dismissible={!create.isPending}
      resetKey={`${step}:${confirmDiscard ? 'discard' : 'body'}`}
      title={
        confirmDiscard
          ? 'Discard changes?'
          : step === 'provider'
            ? 'Choose a provider'
            : 'Add a provider credential'
      }
      subtitle={
        confirmDiscard
          ? 'This credential has not been added yet'
          : step === 'provider'
            ? 'The list comes from OpenRouter, not from typing'
            : 'OpenRouter, via this Management key'
      }
    >
      {/* The confirmation REPLACES the sheet body (#1): the form (state
          survives in `form`) is unmounted while confirming, so Add
          credential cannot submit from beneath its own discard prompt and
          tab order cannot run from the prompt into a still-live form. The
          container is a real header node so focus can land on it (#24). */}
      {confirmDiscard ? (
        <View style={{ gap: theme.spacing.md }}>
          {/* Only the Notice is the focusable header node: grouping the
              buttons into an accessible container would hide them from SR
              traversal, so they stay siblings outside it. */}
          <View
            ref={confirmHeadingRef}
            accessible
            accessibilityRole="header"
            {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
            accessibilityLabel="Discard changes to this credential? The provider key and details you entered will be lost. You would have to paste the key in again."
          >
            <Notice
              tone="warning"
              title="Discard changes to this credential?"
              body="The provider key and details you entered will be lost. You would have to paste the key in again."
            />
          </View>
          <View style={{ gap: theme.spacing.md }}>
            <Button
              label="Keep editing"
              variant="secondary"
              block
              onPress={() => {
                const returnStep = confirmStepRef.current;
                pendingFocusRef.current = returnStep === 'form' ? 'secret' : 'search';
                setConfirmDiscard(false);
                setStep(returnStep);
                // Android's focus helper is a no-op: without this the
                // Keep-editing return is silent and TalkBack drops to the
                // top of the form, mirroring the opening announce.
                say(returnStep === 'form' ? 'Credential form' : 'Provider picker');
              }}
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
      ) : step === 'provider' ? (
        <View style={{ gap: theme.spacing.md }}>
          {/* Defense in depth: the create error normally renders on the form
              step, but if the user is somehow on the picker while a create
              failed or is in flight, the failure must still be visible here
              rather than silently hidden. */}
          {ambiguousNotice}
          {createError ? <ErrorState error={createError} compact /> : null}
          <TextField
            variant="search"
            inputRef={searchInputRef}
            label="Search providers"
            hint="Matches provider names and short codes (like “openai”)."
            value={search}
            onChangeText={(value) => {
              setSearch(value);
              setProviderVisibleCount(PROVIDER_PAGE_SIZE);
            }}
            onClear={() => {
              setSearch('');
              setProviderVisibleCount(PROVIDER_PAGE_SIZE);
              // Clearing unmounts the clear button itself (#24): land focus
              // back on the still-mounted input instead of dropping to body.
              focusSearchInput();
            }}
            clearAccessibilityLabel="Clear provider search"
            placeholder="OpenAI, Anthropic, Google…"
            returnKeyType="search"
          />

          {providersOfflinePending ? (
            <ErrorState
              error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
              onRetry={() => void providers.refetch()}
              busy={providers.isFetching}
              paused={providers.fetchStatus === 'paused'}
              compact
            />
          ) : providers.isPending ? (
            <SkeletonList rows={5} />
          ) : null}

          {providers.isError && providers.data === undefined ? (
            <ErrorState
              error={providers.error as ApiError}
              onRetry={() => void providers.refetch()}
              busy={providers.isFetching}
              paused={providers.fetchStatus === 'paused'}
              compact
            />
          ) : providers.isError ? (
            // A failed background refetch must not hide a cached catalogue
            // (#21): the list below still renders from retained data.
            <PartialNotice
              failedCount={1}
              phrase="Provider list failed to load — showing the cached list"
              retryAccessibilityLabel="Retry provider names"
              paused={providers.fetchStatus === 'paused'}
              busy={providers.isFetching}
              disabledUntil={toApiError(providers.error).retryAfterUntil}
              announceOnMount
              onRetry={() => void providers.refetch()}
            />
          ) : null}

          {providers.data !== undefined && filteredProviders.length === 0 ? (
            <EmptyState
              compact
              title={providerFiltering ? 'No matching provider' : 'No providers'}
              body={
                providerFiltering
                  ? 'OpenRouter publishes a fixed list of supported providers. Clear the search to see all of them.'
                  : 'OpenRouter returned no providers.'
              }
            />
          ) : null}

          {providers.data !== undefined && visibleProviders.length > 0 ? (
            <Surface
              level="sunken"
              bordered
              style={{ borderColor: theme.colors.borderStrong, overflow: 'hidden' }}
            >
              {visibleProviders.map((provider, index) => (
                <ProviderRow
                  key={provider.slug}
                  index={index}
                  name={provider.name ?? provider.slug}
                  slug={provider.slug}
                  tabStop={index === providerTabStopIndex}
                  disabled={create.isPending}
                  showDivider={index > 0}
                  onRegisterRow={registerProviderRow}
                  onSelect={selectProviderAt}
                  onKeyDown={onProviderKeyDown}
                />
              ))}
            </Surface>
          ) : null}
          {filteredProviders.length > visibleProviders.length ? (
            cappedProviderVisibleCount < PROVIDER_WINDOW_CAP ? (
              <Button
                label={`Show more providers (${filteredProviders.length - visibleProviders.length} more)`}
                variant="ghost"
                size="sm"
                onPress={() =>
                  setProviderVisibleCount((count) =>
                    Math.min(count + PROVIDER_PAGE_SIZE, PROVIDER_WINDOW_CAP)
                  )
                }
                style={{ alignSelf: 'flex-start' }}
                accessibilityHint="Shows more providers in this picker"
              />
            ) : (
              <Text variant="caption" tone="tertiary">
                {filteredProviders.length - visibleProviders.length} more — refine search.
              </Text>
            )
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
              style={({
                pressed,
                hovered,
                focused,
              }: {
                pressed: boolean;
                hovered?: boolean;
                focused?: boolean;
              }) => [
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
                  borderColor: theme.colors.borderStrong,
                  backgroundColor:
                    pressed || (hovered && !create.isPending)
                      ? theme.colors.surfacePressed
                      : theme.colors.surfaceSunken,
                },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text variant="body">
                  {selectedProvider?.name ??
                    providerNames.get(form.provider ?? '') ??
                    form.provider}
                </Text>
                <Text variant="caption" tone="tertiary">
                  {form.provider} · tap to change
                </Text>
              </View>
              <Icon name="chevron" size={16} tone="tertiary" />
            </Pressable>
            {providerGone ? (
              <Text variant="caption" tone="danger" accessibilityRole="alert">
                This provider is no longer in the catalogue. Tap to choose a different provider.
              </Text>
            ) : null}
          </View>

          <TextField
            testID="byok-secret"
            inputRef={secretInputRef}
            label="Provider key"
            hint={
              captureBlocked && form.reveal
                ? 'Screen-capture protection is unavailable on this device, so this key can be captured while it is shown.'
                : `Paste the key from the provider's own dashboard. This app does not save the key itself on this device${
                    Platform.OS === 'web'
                      ? ' — on web it stores only a one-way SHA-256 hash of the pasted key in sessionStorage, solely so the clipboard copy can be cleared after a reload'
                      : ''
                  }; a pasted copy stays in your clipboard until you clear it or submit or discard here — it clears automatically in about a minute${
                    Platform.OS === 'ios'
                      ? ', but the copy may sync to nearby devices via Universal Clipboard before then,'
                      : Platform.OS === 'android'
                        ? ', and Android may show a clipboard preview of it,'
                        : ''
                  } and your keyboard history may retain a copy even after the clipboard is cleared.`
            }
            error={secretError}
            mono
            inputFontSize={16}
            value={form.secret}
            onChangeText={setSecret}
            onSelectionChange={(event) => {
              secretLiveSelectionRef.current = event.nativeEvent.selection;
            }}
            onFocus={() => {
              secretFocusedRef.current = true;
              secretBlurSnapshotRef.current = null;
            }}
            onBlur={() => {
              secretFocusedRef.current = false;
              // Blur-time caret snapshot (#0): on web, tapping the eye
              // toggle blurs the field moments before `toggleReveal`
              // runs, so the restore reads this instead of a dead input.
              secretBlurSnapshotRef.current = {
                at: Date.now(),
                selection:
                  secretLiveSelectionRef.current ?? readInputSelection(secretInputRef.current),
              };
              // Registration backstop (#25) for a secret typed char-by-char
              // (no paste-shaped delta): once the field is left, the typed
              // value is the clipboard-relevant secret to cover. Slot-free
              // only (#17): after paste-then-edit the live paste registration
              // belongs to the first-pasted value still on the clipboard, and
              // displacing it with the edited value would orphan that paste.
              const trimmed = form.secret.trim();
              if (trimmed && rememberCopiedSecretIfSlotFree(trimmed))
                firstPastedSecretRef.current = trimmed;
            }}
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
            {/* After a submit attempt with no workspace picked (#4): adjacent
                to the scope heading it names, as an alert, so a screen-reader
                user hears why Add credential sent nothing — the caption at
                the bottom of the list was neither announced nor near the
                control it explains. */}
            {workspaceError && !scopeBlocked ? (
              <Text variant="caption" tone="danger" accessibilityRole="alert">
                {workspaceError}
              </Text>
            ) : null}
            {/* The scope Segmented always renders (#18): Global needs no
                roster, so it stays selectable while workspaces load or fail;
                only the Workspace choice is unavailable until the roster is
                known — rendered disabled-with-reason via Segmented's
                per-option disabled, with the reason also captioned here. */}
            <Segmented
              options={scopeOptions}
              value={workspaceOptionBlocked ? 'global' : form.scope}
              disabled={create.isPending}
              onChange={(scope) => {
                setForm((current) => ({ ...current, scope, workspaceId: null }));
                // A fresh scope choice is not a fresh error (#4): the
                // deferred message waits for the next submit attempt.
                setSubmitAttempted(false);
              }}
              accessibilityLabel="Workspace scope"
            />
            {/* Consequence line BELOW the control (#1): the caption above
                the Segmented described the unpicked Global option even
                after Workspace was chosen and its list appeared. Now it
                reads as the consequence of the current selection. */}
            <Text variant="caption" tone="tertiary">
              {workspacesPending || workspacesFailed || workspacesOfflinePending
                ? 'Workspaces have not loaded yet, so this credential will be global. Workspace scope becomes available once they load.'
                : workspaceRows && workspaceRows.length > 0
                  ? effectiveScope === 'workspace'
                    ? 'Workspace scope means only the workspace you pick below can use this key.'
                    : 'Global means every workspace on the account can use this key.'
                  : 'This account has no workspaces, so a credential here is always global.'}
            </Text>
            {workspacesFailedCached ? (
              <PartialNotice
                failedCount={1}
                phrase="Workspace list failed to refresh — showing the cached list"
                retryAccessibilityLabel="Retry workspace names"
                paused={workspaces.fetchStatus === 'paused'}
                busy={workspaces.isFetching}
                disabledUntil={toApiError(workspaces.error).retryAfterUntil}
                announceOnMount
                onRetry={() => void workspaces.refetch()}
              />
            ) : null}
            {workspacesOfflinePending ? (
              <ErrorState
                error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                onRetry={() => void workspaces.refetch()}
                busy={workspaces.isFetching}
                paused={workspaces.fetchStatus === 'paused'}
                compact
              />
            ) : workspacesPending ? (
              <>
                <Text variant="caption" tone="tertiary">
                  Reading workspaces…
                </Text>
                <SkeletonPulse accessibilityLabel={null}>
                  <Skeleton height={48} radius={theme.radius.sm} />
                </SkeletonPulse>
              </>
            ) : workspacesFailed ? (
              <ErrorState
                error={workspaces.error as ApiError}
                onRetry={() => void workspaces.refetch()}
                busy={workspaces.isFetching}
                paused={workspaces.fetchStatus === 'paused'}
                compact
              />
            ) : workspaceRows && workspaceRows.length > 0 && effectiveScope === 'workspace' ? (
              <>
                {/* Search over the full roster (#3): the picker window is
                    capped, so this is the only path to a workspace past
                    the cap — filtering happens before slicing. */}
                <TextField
                  variant="search"
                  label="Search workspaces"
                  hint="Matches workspace names and slugs."
                  value={workspaceSearch}
                  onChangeText={(value) => {
                    setWorkspaceSearch(value);
                    setWorkspaceVisibleCount(PROVIDER_PAGE_SIZE);
                  }}
                  onClear={() => {
                    setWorkspaceSearch('');
                    setWorkspaceVisibleCount(PROVIDER_PAGE_SIZE);
                  }}
                  clearAccessibilityLabel="Clear workspace search"
                  placeholder="Workspace name or slug…"
                  returnKeyType="search"
                  editable={!create.isPending}
                />
                {filteredWorkspaceRows.length === 0 ? (
                  <Text variant="caption" tone="tertiary">
                    No workspaces match that search. Clear it to see every workspace.
                  </Text>
                ) : (
                  <WorkspacePicker
                    visibleWorkspaces={visibleWorkspaces}
                    selectedWorkspaceId={form.workspaceId}
                    disabled={create.isPending}
                    totalCount={filteredWorkspaceRows.length}
                    visibleCount={cappedWorkspaceVisibleCount}
                    onRegisterRow={registerWorkspaceRow}
                    onSelect={selectWorkspaceAt}
                    onKeyDown={onWorkspaceKeyDown}
                    onShowMore={showMoreWorkspaces}
                  />
                )}
              </>
            ) : null}
          </View>

          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="overline" tone="tertiary">
              Behaviour
            </Text>
            {/* Grouped surface with dividers (#4), like every other toggle
                stack: bare inset rows painted one square pressed slab with
                no boundary between them. `borderStrong` because this group
                sits on the Sheet's elevated ground, where the plain border
                token is ~1.03:1 in dark — no visible boundary at all (#0). */}
            <RowGroup borderTone="borderStrong">
              <ToggleRow
                label="Fallback"
                detail="Only tried after the other credentials for this provider are exhausted."
                value={form.isFallback}
                disabled={create.isPending}
                onToggle={setIsFallback}
              />
              <ToggleRow
                label="Required"
                detail="Requests must use this provider's key rather than fall back to OpenRouter credit."
                value={form.isRequired}
                disabled={create.isPending}
                onToggle={setIsRequired}
              />
              <ToggleRow
                label="BYOK only"
                detail="Requests routed to this credential must be backed by your own key — with no usable credential they fail instead of falling back to credit."
                value={form.isByokOnly}
                disabled={create.isPending}
                onToggle={setIsByokOnly}
              />
            </RowGroup>
          </View>

          <View style={{ gap: theme.spacing.xs }}>
            <Notice
              tone="warning"
              title="No allowlists on this credential"
              body={`This credential is created with no allowlists — ${
                effectiveScope === 'workspace'
                  ? 'any key in this workspace can use it, for any user, on any model'
                  : 'any key on this account can use it, for any user, on any model'
              }.`}
            />
            <InlineLink
              role="link"
              label="Set allowlists at openrouter.ai/settings/integrations"
              onPress={() =>
                void openExternalOrSay(
                  BYOK_SETTINGS_URL,
                  say,
                  'openrouter.ai/settings/integrations'
                )
              }
            />
          </View>

          {ambiguousNotice}
          {createError ? <ErrorState error={createError} compact /> : null}

          <View style={styles.sheetActions}>
            <Button
              label="Cancel"
              variant="ghost"
              onPress={handleClose}
              disabled={create.isPending}
              accessibilityHint={
                create.isPending ? 'Please wait while your key is being sent' : undefined
              }
              style={styles.sheetButton}
            />
            <Button
              label="Add credential"
              onPress={handleCreate}
              loading={create.isPending}
              // `needsWorkspace` deliberately not in `disabled` (#4): a
              // disabled button cannot be attempted, so it could never say
              // why it would not submit. Pressing it with no workspace
              // picked surfaces the alert by the scope heading instead.
              disabled={!canSubmit}
              style={[styles.sheetButton, styles.sheetButtonWide]}
              leading={<Icon name="add" size={16} />}
              accessibilityHint={
                needsWorkspace
                  ? 'Choose a workspace first — nothing is sent until the scope is picked'
                  : ambiguousCreateError
                    ? 'Close this sheet and check the credential list before adding another'
                    : retryWaiting
                      ? 'Wait for the server-requested wait to elapse before trying again'
                      : trimmedSecret.length === 0
                        ? 'Paste the provider key first'
                        : providerGone
                          ? 'Choose a different provider first — this one is no longer in the catalogue'
                          : 'Sends the provider key to OpenRouter. It cannot be read back afterwards.'
              }
            />
          </View>
        </View>
      )}
    </Sheet>
  );
}

/* ------------------------------------------------------------ row ---- */

/**
 * The sighted/SR facts block of a credential card, memo-isolated from the
 * action row (#11): a toggle flight elsewhere flips the broadcast
 * `togglePending` prop on every row, and only the small actions block must
 * re-render for that — this block (full allowed-models join, timestamp
 * formatting, chip rows) re-renders only when this credential's own facts
 * change. The `a11yLabel`/`caption` strings arrive pre-memoized from
 * `CredentialRow`, so a disabled-flip does not re-join them either.
 *
 * The allowed-models expander sits OUTSIDE the grouped identity node
 * (#0): inside an `accessible` View it collapses into the parent stop on
 * iOS and is unreachable by VoiceOver/Switch/Voice Control. It is a
 * bespoke Pressable (not `InlineLink`, which has no expanded state) with
 * the FilterPill treatment: 44pt box, pressed/hover wash, visible web
 * focus ring, and 13pt native hitSlop (ineffective on web, where the
 * 44pt box carries the target).
 */
const CredentialFacts = memo(function CredentialFacts({
  credential,
  providerName,
  name,
  scopeValue,
  scopeDetail,
  a11yLabel,
  caption,
}: {
  credential: ByokCredential;
  providerName: string;
  name: string;
  scopeValue: string;
  scopeDetail: string;
  a11yLabel: string;
  caption: string;
}) {
  const theme = useTheme();
  // Sighted expansion for the allowed-models list (#6): collapsed shows the
  // first two models plus an explicit "+N more"; expanded shows the full
  // list. (SR users already hear the full list in the row label above.)
  const [modelsExpanded, setModelsExpanded] = useState(false);
  // Length-based truncation (#0): one or two long ids can exceed the
  // collapsed two-line cap with no "+N more" (the count gate never fires),
  // so the expander is driven by the rendered line count instead.
  const [modelsTruncated, setModelsTruncated] = useState(false);
  const flags = useMemo(() => flagsFor(credential), [credential]);
  const isDisabled = credential.disabled === true;
  const mask = credential.label;
  const allowedModels = credential.allowed_models ?? [];
  const collapsedModels = allowedModels.slice(0, 2).join(', ');
  const orderText =
    credential.sort_order == null ? 'Order not reported' : `Order ${credential.sort_order}`;
  return (
    <>
      {/* The identity block is one accessibility node so it reads as a
          sentence; the models expander and the action row below stay
          outside it, so assistive tech still reaches them as controls. */}
      <View accessible accessibilityLabel={a11yLabel}>
        <ListRow
          title={name}
          // A disabled credential reads de-emphasized at a glance (#2), the
          // Keys screen's titleTone treatment — the Disabled chip remains.
          titleTone={isDisabled ? 'secondary' : 'primary'}
          subtitle={
            mask ? `${providerName} · ${mask}` : `${providerName} · no masked snippet reported`
          }
          value={scopeValue}
          detail={scopeValue === 'Unknown workspace' ? `${scopeDetail} · ${orderText}` : orderText}
          valueTone={isDisabled ? 'disabled' : 'primary'}
        />
        <View
          style={[
            styles.flagsRow,
            {
              paddingHorizontal: theme.spacing.lg,
              // No phantom gap (#2): the common flagless card must not carry
              // the flagged cards' paddingBottom dead band.
              paddingBottom: flags.length > 0 ? theme.spacing.sm : 0,
            },
          ]}
        >
          {flags.map((flag) => (
            <Chip key={flag.label} label={flag.label} tone={flag.tone} />
          ))}
          {/* No "No restrictions" chip (#2): the caption below already
              states that fact and its scope consequence — saying it twice
              at two weights made the amber chip the loudest element on
              unrestricted cards. Restricted credentials get caption alone. */}
        </View>
        <View style={[styles.restrictionRow, { paddingHorizontal: theme.spacing.lg }]}>
          {/* Caption/secondary (#6): the restriction status is the security
              substance of the card, not metadata at the smallest token. */}
          <Text variant="caption" tone="secondary">
            {caption}
          </Text>
          {credential.created_at ? (
            <Text variant="micro" tone="tertiary" style={{ marginTop: theme.spacing.sm }}>
              Added {formatTimestamp(credential.created_at)}
            </Text>
          ) : null}
        </View>
      </View>

      {allowedModels.length > 0 ? (
        <View
          style={{
            paddingHorizontal: theme.spacing.lg,
            paddingBottom: theme.spacing.sm,
          }}
        >
          {/* AT-hidden (#14): the grouped identity label above already
              carries the FULL allowed-models list, so this sighted preview
              (collapsed: first two only) would speak a partial duplicate
              list before the expander. The expander stays reachable. */}
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...(Platform.OS === 'web'
              ? ({ 'aria-hidden': true } as Record<string, unknown>)
              : null)}
          >
            <Text
              variant="mono"
              tone="tertiary"
              numberOfLines={modelsExpanded ? undefined : 2}
              style={{ marginTop: 2 }}
              onTextLayout={(event) => {
                if (modelsExpanded) return;
                const overflow = event.nativeEvent.lines.length > 2;
                setModelsTruncated((current) => (current === overflow ? current : overflow));
              }}
            >
              {modelsExpanded ? allowedModels.join(', ') : collapsedModels}
            </Text>
          </View>
          {allowedModels.length > 2 || modelsTruncated ? (
            <Pressable
              onPress={() => setModelsExpanded((current) => !current)}
              accessibilityRole="button"
              accessibilityLabel={
                modelsExpanded
                  ? 'Show fewer allowed models'
                  : allowedModels.length > 2
                    ? `Show all ${allowedModels.length} allowed models`
                    : 'Show all allowed models'
              }
              accessibilityState={{ expanded: modelsExpanded }}
              {...(Platform.OS === 'web'
                ? ({ 'aria-expanded': modelsExpanded } as Record<string, unknown>)
                : null)}
              hitSlop={Platform.OS === 'web' ? 0 : 13}
              style={({
                pressed,
                hovered,
                focused,
              }: {
                pressed: boolean;
                hovered?: boolean;
                focused?: boolean;
              }) => [
                {
                  alignSelf: 'flex-start' as const,
                  marginTop: 2,
                  minHeight: 44,
                  justifyContent: 'center' as const,
                  paddingHorizontal: theme.spacing.xs,
                  borderRadius: theme.radius.sm,
                },
                pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
                focused
                  ? {
                      outlineColor: theme.colors.accent,
                      outlineWidth: 2,
                      outlineStyle: 'solid' as const,
                      borderRadius: theme.radius.sm,
                    }
                  : null,
              ]}
            >
              <Text variant="caption" tone="accent">
                {modelsExpanded
                  ? 'Show less'
                  : allowedModels.length > 2
                    ? `+${allowedModels.length - 2} more`
                    : 'Show all'}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </>
  );
});

/**
 * Enable/Disable + Delete (and this row's toggle-failure notice), memo'd
 * separately (#11) so the broadcast pending/retry props re-render only
 * this small block. The safety property is preserved: every row's
 * Enable/Disable stays disabled while any toggle (or a row-restore walk)
 * is in flight — handled here via `togglePending`, not in the facts above.
 * Both button hosts are registered by credential id/trackers so focus can
 * land back on this row after a delete-sheet dismissal or a retry (#19).
 */
const CredentialActions = memo(function CredentialActions({
  credential,
  subject,
  busy,
  togglePending,
  toggleFailure,
  onToggleDisabled,
  onDelete,
  registerDeleteInvoker,
  registerToggleInvoker,
}: {
  credential: ByokCredential;
  subject: string;
  busy: boolean;
  togglePending: boolean;
  toggleFailure: { error: ApiError; onRetry: () => void; retrying?: boolean } | null;
  onToggleDisabled: (credential: ByokCredential, subject: string) => void;
  onDelete: (credential: ByokCredential) => void;
  registerDeleteInvoker: (id: string, node: View | null) => void;
  registerToggleInvoker: (id: string, node: View | null) => void;
}) {
  const theme = useTheme();
  const isDisabled = credential.disabled === true;
  const registerDeleteButton = useCallback(
    (node: View | null) => registerDeleteInvoker(credential.id, node),
    [credential.id, registerDeleteInvoker]
  );
  const registerToggleButton = useCallback(
    (node: View | null) => registerToggleInvoker(credential.id, node),
    [credential.id, registerToggleInvoker]
  );
  return (
    <>
      <View
        style={[
          styles.rowActions,
          { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md },
        ]}
      >
        <Button
          ref={registerToggleButton}
          label={isDisabled ? 'Enable' : 'Disable'}
          accessibilityLabel={`${isDisabled ? 'Enable' : 'Disable'} ${subject}`}
          variant="secondary"
          size="sm"
          onPress={() => onToggleDisabled(credential, subject)}
          disabled={busy || togglePending}
          accessibilityHint={
            isDisabled
              ? 'Lets OpenRouter use this credential again'
              : 'Stops OpenRouter using this credential without deleting it'
          }
        />
        <Button
          ref={registerDeleteButton}
          label="Delete"
          accessibilityLabel={`Delete ${subject}`}
          variant="destructive"
          size="sm"
          onPress={() => onDelete(credential)}
          disabled={busy || togglePending}
          leading={<Icon name="delete" size={14} />}
          accessibilityHint="Opens a confirmation. Deletion wipes the key material and cannot be undone."
        />
      </View>

      {toggleFailure ? (
        <View
          style={[
            styles.rowFailure,
            { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md },
          ]}
        >
          <Notice
            tone="danger"
            alert
            title="Couldn't change this credential"
            body={`${toggleFailure.error.message} This screen still shows the previous state, but the change could not be confirmed.`}
          />
          {toggleFailure.error.retryable ? (
            <Button
              label="Retry"
              variant="secondary"
              size="sm"
              onPress={toggleFailure.onRetry}
              disabled={toggleFailure.retrying === true}
              loading={toggleFailure.retrying === true}
              style={{ alignSelf: 'flex-start' }}
              accessibilityHint="Tries the same enable or disable again"
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
});

/**
 * Memoized so a `FlatList` re-render that does not touch this credential (a
 * Load-more page landing, the create sheet opening, another row's toggle
 * settling) does not re-render every card on a low-end phone. The callbacks
 * are the screen's stable `useCallback`s taking the credential itself, so no
 * per-row closure is allocated by the list's `renderItem`. The expensive
 * derived strings (full a11y label, restriction caption) are memoized on
 * the credential itself (#11), so a broadcast pending flip — which still
 * reaches this row — does not re-join or re-format them.
 */
const CredentialRow = memo(function CredentialRow({
  credential,
  providerName,
  name,
  scopeValue,
  scopeDetail,
  togglePending,
  toggleFailure,
  onToggleDisabled,
  onDelete,
  registerDeleteInvoker,
  registerToggleInvoker,
  busy,
}: {
  credential: ByokCredential;
  // Primitives extracted per row in renderItem (#13): the workspaces/
  // providers Maps change identity on every refetch (structuralSharing:
  // false upstream), which defeated this memo for every row. Strings
  // compare by value, so an identical-content refetch no longer re-renders.
  providerName: string;
  name: string;
  scopeValue: string;
  scopeDetail: string;
  /** Any toggle in flight: disables every row's Enable/Disable (#16). */
  togglePending: boolean;
  /** This row's failed toggle, rendered inline where it happened (#29). */
  toggleFailure: { error: ApiError; onRetry: () => void; retrying?: boolean } | null;
  onToggleDisabled: (credential: ByokCredential, subject: string) => void;
  onDelete: (credential: ByokCredential) => void;
  /**
   * Captures this row's Delete button host node for the delete sheet's
   * `returnFocus` (#0): the screen keeps nodes by credential id and reads
   * the invoker back when the confirmation opens. Stable for the screen's
   * lifetime, so the memo above is untouched.
   */
  registerDeleteInvoker: (id: string, node: View | null) => void;
  /** Same capture for the Enable/Disable button, for post-retry focus (#19). */
  registerToggleInvoker: (id: string, node: View | null) => void;
  busy: boolean;
}) {
  const mask = credential.label;
  const caption = useMemo(() => allowlistCaption(credential), [credential]);

  // Every visible fact inside the grouped identity node must be in this
  // label or a screen-reader user can never reach it: the allowlist
  // restriction lines, the allowed-models list, and the added date below
  // are all collapsed into this one stop.
  // Dedupe (#9): an unnamed credential's name IS the provider title, and
  // 'disabled' is already in the flags — saying either twice is noise.
  const a11yLabel = useMemo(
    () =>
      [
        name !== providerName ? name : null,
        providerName,
        mask ? `key ${mask}` : null,
        scopeValue === 'Global'
          ? 'global, every workspace'
          : scopeValue === 'Unknown workspace'
            ? `scoped to unknown workspace ${scopeDetail}`
            : scopeValue === 'Workspace'
              ? 'workspace name not loaded yet'
              : `scoped to ${scopeValue}`,
        credential.sort_order == null
          ? 'order not reported'
          : `reported order ${credential.sort_order}`,
        ...flagsFor(credential).map((flag) => flag.label.toLowerCase()),
        caption,
        credential.allowed_models && credential.allowed_models.length > 0
          ? `allowed models: ${credential.allowed_models.join(', ')}`
          : null,
        credential.created_at ? `added ${formatTimestamp(credential.created_at)}` : null,
      ]
        .filter(Boolean)
        .join(', '),
    [credential, name, providerName, scopeValue, scopeDetail, mask, caption]
  );

  // Per-credential announced names: N cards each offering a bare "Disable"
  // is indistinguishable in the elements rotor / voice control, and Disable
  // is an immediate mutation. Name the credential (provider + masked snippet
  // included, so two unnamed same-provider credentials still differ).
  const subject = `${name}${name !== providerName ? `, ${providerName}` : ''}${mask ? `, key ${mask}` : ''}`;
  return (
    <Surface level="base">
      <CredentialFacts
        credential={credential}
        providerName={providerName}
        name={name}
        scopeValue={scopeValue}
        scopeDetail={scopeDetail}
        a11yLabel={a11yLabel}
        caption={caption}
      />
      <CredentialActions
        credential={credential}
        subject={subject}
        busy={busy}
        togglePending={togglePending}
        toggleFailure={toggleFailure}
        onToggleDisabled={onToggleDisabled}
        onDelete={onDelete}
        registerDeleteInvoker={registerDeleteInvoker}
        registerToggleInvoker={registerToggleInvoker}
      />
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

/**
 * The list's pull-to-refresh control, as a descendant of `Screen` (#13):
 * the screen component that returns `<Screen>` sits outside the
 * refresh-disabled context `Screen` publishes, so it cannot read the
 * deadline-retired state itself — this wrapper is that reader (the
 * Models/Keys pattern), gating the native control with the same value the
 * web pill uses. `children` forwards untouched: on Android RN clones the
 * refresh element with the `NativeScrollView` as its child.
 */
function ByokRefreshControl({
  refreshing,
  onRefresh,
  title,
  children,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  title?: string;
  children?: React.ReactNode;
}) {
  const refreshDisabled = useScreenRefreshDisabled();
  const theme = useTheme();
  return (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={onRefresh}
      enabled={!refreshDisabled}
      title={title}
      tintColor={theme.colors.textTertiary}
      titleColor={theme.colors.textTertiary}
      colors={[theme.colors.accent]}
      progressBackgroundColor={theme.colors.surfaceElevated}
    >
      {children}
    </RefreshControl>
  );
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
  const { say } = useByokAnnounce();
  const queryClient = useQueryClient();
  const router = useRouter();
  const theme = useTheme();
  const tier = useCredentialTier();
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialHasProfile = useCredentialStore((s) => s.profile !== null);
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  // Sheet return-focus (#0): the create sheet returns to its "Add a
  // credential" invoker (the pinned header button, or the empty-state
  // button while the list is empty — never both mounted at once, so one
  // ref serves both). `Button` forwards its host ref for exactly this.
  // The delete sheet returns to the Delete button of the row that armed
  // it, captured by credential id in `confirmDelete`.
  const createInvokerRef = useRef<View | null>(null);
  const deleteInvokerNodesRef = useRef(new Map<string, View | null>());
  // Enable/Disable button hosts by credential id (#19): post-retry focus
  // lands on the restored row's toggle instead of dropping to the body
  // when the pressed Retry unmounts itself.
  const toggleInvokerNodesRef = useRef(new Map<string, View | null>());
  // Post-commit focus/announce pendings (#19): set in the press handler,
  // consumed by an effect after the state commit they depend on.
  const pendingRetryFocusRef = useRef<string | null>(null);
  const pendingClearFilterRef = useRef(false);
  const deleteReturnFocusRef = useRef<View | null>(null);
  const deleteInvokerIdRef = useRef<string | null>(null);
  // State, not a ref: the Sheet reads `returnFocus.label` from render
  // props at dismissal time, and refs may not be read during render.
  const [deleteInvokerLabel, setDeleteInvokerLabel] = useState('Delete credential');
  const registerDeleteInvoker = useCallback((id: string, node: View | null) => {
    if (node) deleteInvokerNodesRef.current.set(id, node);
    else deleteInvokerNodesRef.current.delete(id);
  }, []);
  const registerToggleInvoker = useCallback((id: string, node: View | null) => {
    if (node) toggleInvokerNodesRef.current.set(id, node);
    else toggleInvokerNodesRef.current.delete(id);
  }, []);
  // Fallback landing spot when a sheet's invoker no longer exists (the
  // credential was just deleted, so its Delete button unmounted with the
  // row): the pinned title is always mounted.
  const screenTitleRef = useRef<any>(null);
  const focusScreenTitle = useCallback(() => {
    focusAccessibilityNode(screenTitleRef.current);
  }, []);
  // `/api/v1/byok` is Management-key-only. `keys.manage` is the capability the
  // matrix currently exposes for the account-admin surface, and it is the same
  // credential class as this route; a dedicated `byok.manage` belongs in
  // `capabilities.ts`, which is not this screen's file to edit.
  const canManage = useCan('byok.manage');

  const query = useByokCredentials(tier, canManage);
  const online = useIsOnline();
  const offlinePending = isOfflinePending(query.isPending, query.fetchStatus, online);
  // Stagger the secondary reads behind the primary credentials read (#12,
  // the Guardrails/Usage latch): workspaces + the full public provider
  // catalogue wait until the headline list settles (success *or* error),
  // with a bounded 3s fallback per credential episode. Row placeholders
  // (slug fallback, "Workspace not loaded yet") already make deferred
  // names safe. The create sheet's own visible-gated copies share the
  // cache keys and still fire on sheet open — a user-initiated read.
  const epoch = useCredentialEpoch();
  const latchEpisode = `${epoch}:${tier ?? 'none'}`;
  const [secondaryReady, setSecondaryReady] = useState(false);
  const [latchEpisodeSeen, setLatchEpisodeSeen] = useState(latchEpisode);
  if (latchEpisodeSeen !== latchEpisode) {
    setLatchEpisodeSeen(latchEpisode);
    setSecondaryReady(false);
  }
  const primarySettled = query.isSuccess || query.isError;
  if (primarySettled && !secondaryReady) setSecondaryReady(true);
  useEffect(() => {
    if (!canManage || secondaryReady) return;
    const fallback = setTimeout(() => setSecondaryReady(true), 3_000);
    return () => clearTimeout(fallback);
  }, [canManage, secondaryReady, latchEpisode]);
  const workspacesQuery = useWorkspaces(tier, canManage && secondaryReady);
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
  // When the extra pages were fetched (#13): page-1 refetches advance the
  // page-1 clock without re-reading extras, so the merged list's freshness
  // stamp is the min of the two, plus a "loaded earlier" suffix.
  const [extrasFetchUpdatedAt, setExtrasFetchUpdatedAt] = useState<number | null>(null);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreStalled, setLoadMoreStalled] = useState(false);
  const [failedToggleId, setFailedToggleId] = useState<string | null>(null);
  // Row-restore walk in flight (#15): disables every toggle and both Retry
  // buttons for the walk's duration — the walk itself is single-flighted
  // on the ref below, set synchronously at `retryToggle` entry.
  const [retryToggleInProgress, setRetryToggleInProgress] = useState(false);
  const retryToggleInFlightRef = useRef(false);
  const lastToggleRef = useRef<{ id: string; disabled: boolean; subject: string } | null>(null);
  // Single-flight toggle guard (#16): a ref, set synchronously, because the
  // shared update observer's second mutate() would detach the first call and
  // swallow its onError/onSuccess — losing the extra-page rollback.
  const toggleInFlightRef = useRef(false);
  // Pagination generation (#17/#23): bumped by refresh/reconcile/toggle-error
  // clears so a Load-more page landing late cannot append onto a list that
  // has moved on. The token identifies the live load-more call so a stale
  // call's `finally` cannot clear a newer call's loading flag.
  const paginationGenerationRef = useRef(0);
  const loadMoreTokenRef = useRef(0);
  const loadingMoreRef = useRef(false);
  // Pull-to-refresh single-flight mirror (#10): declared with the other
  // pagination refs so `loadMoreCredentials` (defined before
  // `handleRefresh`) can refuse to start mid-refresh.
  const refreshingRef = useRef(false);
  const extraCredentialsRef = useRef<ByokCredential[]>([]);
  useEffect(() => {
    extraCredentialsRef.current = extraCredentials;
  }, [extraCredentials]);

  // The providers query is read here (not only through `useProviderNames`)
  // so pull-to-refresh can refetch it too — the same query key, so this is
  // the same cache entry the sheet's copy reads.
  const providersQuery = useProviders(canManage && secondaryReady);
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
    const merged = [...page];
    // Dedupe within extras too (#7): two racing appenders could each pass
    // their own stale-closure check, and extras-vs-page dedupe alone let
    // the duplicates straight through into keys and counts.
    for (const credential of extraCredentials) {
      if (seen.has(credential.id)) continue;
      seen.add(credential.id);
      merged.push(credential);
    }
    return sortByOrder(merged);
  }, [query.data, extraCredentials]);
  // Ref mirror for the async toggle-retry restore (#10), which must know
  // whether the failed id is currently shown without closing over `all`.
  const allRef = useRef<ByokCredential[]>([]);
  useEffect(() => {
    allRef.current = all;
  }, [all]);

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

  // Filter-pill roving tabindex (#21, Segmented pattern): the selected pill
  // is the one tab stop; arrows/Home/End move selection (APG radio pattern)
  // and land web focus on the newly selected pill.
  const filterPillRefs = useRef<(View | null)[]>([]);
  const filterValues = useMemo(
    () => [null, ...presentProviders] as (string | null)[],
    [presentProviders]
  );
  // Single stable callbacks (#9): the memoized FilterPill takes index-based
  // register/select/keydown handlers, so its press/registration identities
  // stop churning per screen render.
  const registerFilterPill = useCallback((index: number, node: View | null) => {
    filterPillRefs.current[index] = node;
  }, []);
  const selectFilterPill = useCallback(
    (index: number) => {
      setFilter(filterValues[index] ?? null);
    },
    [filterValues]
  );
  const onFilterPillKeyDown = useCallback(
    (index: number, event: WebKeyDownEvent): void => {
      if (event.repeat) return;
      const move = (target: number) => {
        event.preventDefault?.();
        const next = ((target % filterValues.length) + filterValues.length) % filterValues.length;
        void haptics.selection();
        setFilter(filterValues[next] ?? null);
        focusAccessibilityNode(filterPillRefs.current[next]);
      };
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') move(index + 1);
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') move(index - 1);
      else if (event.key === 'Home') move(0);
      else if (event.key === 'End') move(filterValues.length - 1);
    },
    [filterValues]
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
  // Singular-safe (#8): `credentialCountLabel` carries the 1-credential
  // grammar the pill/load-more announcements already use.
  useEffect(() => {
    if (filter === null || query.isPending || query.isError) return;
    const timer = setTimeout(() => {
      say(`${visible.length} of ${credentialCountLabel(all.length)} shown`);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filter, visible.length, all.length, query.isPending, query.isError, say]);

  // Clear-filter landing (#19): the pressed Clear-filter button unmounts
  // the moment it works (the empty state leaves with the filter), which
  // drops focus to the top/body and — the count effect above early-returns
  // on `filter === null` — announces nothing. Record the intent here;
  // after the commit, announce the resulting count and land focus on the
  // always-mounted "All" pill.
  const handleClearFilter = useCallback(() => {
    pendingClearFilterRef.current = true;
    setFilter(null);
  }, []);
  // Landing armed by the orphaned-filter adjust below (state, not a ref:
  // the adjust runs during render, where ref writes are not allowed).
  const [clearFilterLandingArmed, setClearFilterLandingArmed] = useState(false);
  useEffect(() => {
    if (filter !== null) return;
    if (!pendingClearFilterRef.current && !clearFilterLandingArmed) return;
    pendingClearFilterRef.current = false;
    setClearFilterLandingArmed(false);
    say(`${credentialCountLabel(all.length)} shown`);
    focusAccessibilityNode(filterPillRefs.current[0]);
  }, [filter, all.length, say, clearFilterLandingArmed]);

  // Orphaned filter (#10): deleting (or refreshing away) the last
  // credential of the filtered provider leaves `filter` naming a provider
  // no pill offers — no pill selected and, on web, no tab stop in the
  // radiogroup at all. Clear it once the query has settled with data,
  // arming the clear-filter landing only when the rail is mounted to land
  // on (>1 provider).
  const filterOrphaned =
    filter !== null && query.data !== undefined && !presentProviders.includes(filter);
  // Render-phase adjust (the latchEpisodeSeen pattern above), not an
  // effect: the orphaned value must never commit a render of its own.
  if (filterOrphaned) {
    if (presentProviders.length > 1) setClearFilterLandingArmed(true);
    setFilter(null);
  }

  const unrestrictedCount = useMemo(
    () => all.filter((credential) => !isRestricted(credential)).length,
    [all]
  );
  // Spendable clauses count only ENABLED unrestricted credentials (#4): a
  // disabled unrestricted credential cannot currently be spent by any key,
  // so the header warning must not assert that it can. The config count
  // above (and its title) may still include disabled credentials.
  const enabledUnrestrictedGlobalCount = useMemo(
    () =>
      all.filter(
        (credential) =>
          !isRestricted(credential) &&
          credential.disabled !== true &&
          credential.workspace_id == null
      ).length,
    [all]
  );
  const enabledUnrestrictedCount = useMemo(
    () =>
      all.filter((credential) => !isRestricted(credential) && credential.disabled !== true).length,
    [all]
  );
  const enabledUnrestrictedWorkspaceCount =
    enabledUnrestrictedCount - enabledUnrestrictedGlobalCount;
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
    (id: string, disabled: boolean, previousDisabled: boolean, subject: string) => {
      if (toggleInFlightRef.current) return;
      toggleInFlightRef.current = true;
      lastToggleRef.current = { id, disabled, subject };
      setFailedToggleId(null);
      // A new attempt clears the previous attempt's error first, so a stale
      // failure never sits above a toggle that is now running.
      resetUpdate();
      // Rows shown from an extra page are not in the hook's cache list, so
      // patch them locally (and roll that patch back on error below).
      setExtraCredentials((current) =>
        current.map((row) => (row.id === id ? { ...row, disabled } : row))
      );
      const wasExtra = extraCredentialsRef.current.some((row) => row.id === id);
      updateMutate(
        { id, input: { disabled } },
        {
          onSuccess: (updated) => {
            void haptics.success();
            // Extra-page rows are not in the hook's cache list, and the
            // hook invalidates with `refetchType: 'none'` on success, so
            // without this the row keeps the optimistic guess forever
            // (#14): patch it with the authoritative server record and
            // announce the state the server actually returned.
            if (wasExtra && updated) {
              setExtraCredentials((current) =>
                current.map((row) => (row.id === id ? updated : row))
              );
            }
            const settledDisabled =
              updated && typeof updated.disabled === 'boolean' ? updated.disabled : disabled;
            say(`${settledDisabled ? 'Disabled' : 'Enabled'} ${subject}`);
          },
          onError: () => {
            void haptics.error();
            setFailedToggleId(id);
            if (wasExtra) {
              // The extra-page row's only server truth is a refetch: local
              // rollback cannot prove the PATCH did not land (its response
              // may simply have been lost). Drop the extras so the row
              // converges to the refetched first page / next Load more
              // instead of asserting a state we do not know (#6). The
              // failure renders in the pinned block when its row is gone.
              paginationGenerationRef.current += 1;
              setExtraCredentials([]);
              setFetchedTotal(null);
              setLoadMoreExhausted(false);
              setLoadMoreStalled(false);
            } else {
              setExtraCredentials((current) =>
                current.map((row) => (row.id === id ? { ...row, disabled: previousDisabled } : row))
              );
            }
          },
          onSettled: () => {
            toggleInFlightRef.current = false;
          },
        }
      );
    },
    [updateMutate, resetUpdate, say]
  );

  const handleToggleDisabled = useCallback(
    (credential: ByokCredential, subject: string) => {
      runToggle(credential.id, credential.disabled !== true, credential.disabled === true, subject);
    },
    [runToggle]
  );

  const retryToggle = useCallback(() => {
    const last = lastToggleRef.current;
    if (!last) return;
    // Single-flight (#15): set synchronously for the restore walk below,
    // and never start while a toggle is already in flight — a second
    // press (double-tap Retry was never disabled) or a concurrent toggle
    // must not spawn a competing walk, overwrite `lastToggleRef`, or have
    // its replay silently dropped by `runToggle`'s in-flight guard. A
    // blocked replay retains `failedToggleId` visibly retryable:
    // `runToggle` early-returns before clearing it, and the walk path
    // never clears it except on genuine exhaustion.
    if (retryToggleInFlightRef.current || toggleInFlightRef.current) return;
    pendingRetryFocusRef.current = last.id;
    // Row-gone retry (#10): an extra-page toggle failure dropped the
    // extras, so the credential is not on screen and a plain replay would
    // announce a change to a row that never reappears. Restore first —
    // walk offset pages (the Load-more fetch) until the id is found,
    // appending pages as we go — then replay, which patches the restored
    // extra locally. Only a walk that genuinely exhausts the account
    // (empty page, or offset reached the reported total, with no error)
    // clears the retention and announces not-found; a walk that fails
    // mid-way (offline, 5xx on a later page) keeps the failure pinned and
    // Retry available instead of destroying it (#15). A refetch-append
    // loop is preferred over snapshotting extras at failure, which could
    // resurrect a row deleted elsewhere meanwhile.
    if (allRef.current.some((credential) => credential.id === last.id)) {
      runToggle(last.id, last.disabled, !last.disabled, last.subject);
      return;
    }
    retryToggleInFlightRef.current = true;
    setRetryToggleInProgress(true);
    void (async () => {
      // One credential guard for the whole walk (#8/#22): the client pins
      // the credential across its retry loop, so an unguarded page fetch
      // keeps presenting a wiped/swapped key for tens of seconds after
      // the wipe completes. Disposed in the finally below.
      const guard = credentialWriteGuard();
      try {
        const epochAtCall = useCredentialStore.getState().epoch;
        const wipeGenerationAtCall = currentWipeGeneration();
        const generationAtCall = paginationGenerationRef.current;
        const known = new Set(allRef.current.map((credential) => credential.id));
        const restored: ByokCredential[] = [];
        let offset = query.data?.data.length ?? allRef.current.length;
        let total = query.data?.totalCount ?? null;
        let found = false;
        let walkFailed = false;
        let pagesWalked = 0;
        try {
          while (!found) {
            if (total !== null && offset >= total && restored.length > 0) break;
            if (total !== null && offset >= total && offset > 0) break;
            // Page cap (#12): a server reporting an inflated/null total can
            // otherwise keep this walk paging forever (every toggle and
            // Load more disabled for the screen's life). The zero-new-rows
            // break below is the primary no-progress guard; this generous
            // cap (200 pages ≈ 5000 rows) bounds the duplicate-pages case.
            pagesWalked += 1;
            if (pagesWalked > 200) {
              walkFailed = true;
              break;
            }
            const page = await fetchByokCredentials(
              {
                offset,
                limit: BYOK_PAGE_SIZE,
              },
              guard.signal
            );
            if (useCredentialStore.getState().epoch !== epochAtCall) return;
            if (!isWipeGenerationCurrent(wipeGenerationAtCall)) return;
            if (paginationGenerationRef.current !== generationAtCall) return;
            const rows = page.data ?? [];
            if (page.totalCount != null) total = page.totalCount;
            if (rows.length === 0) break;
            let newRowsThisPage = 0;
            for (const row of rows) {
              if (known.has(row.id)) continue;
              known.add(row.id);
              newRowsThisPage += 1;
              restored.push(row);
              if (row.id === last.id) found = true;
            }
            offset += rows.length;
            // No-progress break (#12): a fully-duplicate page (offset
            // ignored / drift) adds nothing — continuing would loop
            // unboundedly when the reported total is null or inflated.
            // Treat it as a failed walk: the retention + Retry stay.
            if (!found && newRowsThisPage === 0) {
              walkFailed = true;
              break;
            }
            if (!found && total !== null && offset >= total) break;
          }
        } catch {
          // A failed restore page is NOT exhaustion (#15): keep the
          // retention and Retry (handled below), unlike the old fall-
          // through that announced "no longer on the account".
          walkFailed = true;
        }
        if (useCredentialStore.getState().epoch !== epochAtCall) return;
        if (!isWipeGenerationCurrent(wipeGenerationAtCall)) return;
        if (restored.length > 0 && paginationGenerationRef.current === generationAtCall) {
          setExtraCredentials((current) => {
            const existing = new Set(current.map((credential) => credential.id));
            return [...current, ...restored.filter((row) => !existing.has(row.id))];
          });
          setExtrasFetchUpdatedAt(Date.now());
          if (total !== null) setFetchedTotal(total);
          // Let the restored rows commit (and `allRef` mirror) before the
          // replay computes `wasExtra` from the extras ref.
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        }
        if (!found) {
          if (walkFailed) {
            // Pages fetched before the failure stay restored above; the
            // pinned/in-row failure (and its Retry) stays exactly as it
            // was, with the reload failure announced.
            say(
              `Couldn't reload that credential, ${last.subject}. Check your connection, then try Retry again.`
            );
            return;
          }
          setFailedToggleId(null);
          lastToggleRef.current = null;
          resetUpdate();
          say(`That credential is no longer on the account, ${last.subject}. Nothing was changed.`);
          return;
        }
        // Blocked replay (a toggle started during the walk): keep
        // `failedToggleId` so the failure stays visibly retryable.
        if (toggleInFlightRef.current) return;
        runToggle(last.id, last.disabled, !last.disabled, last.subject);
      } finally {
        guard.dispose();
        retryToggleInFlightRef.current = false;
        setRetryToggleInProgress(false);
      }
    })();
  }, [query.data, resetUpdate, runToggle, say]);

  // Post-retry landing (#19): pressing Retry unmounts the pressed notice
  // synchronously (`runToggle` clears `failedToggleId` at replay start),
  // dropping focus. Once the replay settles with the row present, announce
  // the resulting count and land focus on the restored row's toggle (the
  // pinned title when the row is genuinely gone). Runs after the commit,
  // never in the press handler. A failed replay re-pins `failedToggleId`,
  // which holds this off and keeps the pending landing for the next retry.
  useEffect(() => {
    const pendingId = pendingRetryFocusRef.current;
    if (!pendingId) return;
    if (failedToggleId === pendingId || updateIsPending) return;
    pendingRetryFocusRef.current = null;
    if (all.some((credential) => credential.id === pendingId)) {
      say(`${credentialCountLabel(all.length)} shown`);
      focusAccessibilityNode(
        toggleInvokerNodesRef.current.get(pendingId) ?? screenTitleRef.current
      );
    } else {
      focusAccessibilityNode(screenTitleRef.current);
    }
  }, [all, failedToggleId, updateIsPending, say]);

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
    paginationGenerationRef.current += 1;
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
    setLoadMoreStalled(false);
  }, []);

  const handleConfirmDelete = useCallback(() => {
    if (!pendingDelete || removeIsPending) return;
    const deletedId = pendingDelete.id;
    const deletedName = displayName(pendingDelete, providerNames);
    const finishDelete = () => {
      void haptics.success();
      say(`Deleted ${deletedName}`);
      setExtraCredentials((current) => current.filter((row) => row.id !== deletedId));
      // Clear toggle-failure retention for the deleted id (#14): otherwise
      // `failedToggleRowGone` flips true and pins an undismissable
      // "Couldn't change…" (with a Retry that 404-loops) about a credential
      // that no longer exists.
      if (failedToggleId === deletedId) setFailedToggleId(null);
      if (lastToggleRef.current?.id === deletedId) {
        lastToggleRef.current = null;
        resetUpdate();
      }
      // The invoker row is going away with the delete: clear the sheet's
      // returnFocus target so dismissal lands on the title fallback
      // instead of a detached node (#0).
      deleteReturnFocusRef.current = null;
      deleteInvokerIdRef.current = null;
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
  }, [
    failedToggleId,
    pendingDelete,
    providerNames,
    reconcilePagination,
    removeMutate,
    removeIsPending,
    resetUpdate,
    say,
  ]);

  /**
   * Append the next page (by offset into the fetched set) until the server
   * total is covered. A page that adds nothing (empty or fully-duplicate)
   * marks the list exhausted only when the known total is actually covered
   * by what is loaded; otherwise Load more stalls honestly (the total says
   * more exist) instead of claiming "no further" rows (#6).
   */
  const loadMoreCredentials = useCallback(async () => {
    if (loadingMoreRef.current) return;
    // Never race the toggle-retry restore walk (#7): two independent
    // appenders overlapping is what appended the same page twice. The
    // walk's own append already dedupes against current extras; Load more
    // now refuses to start while it runs (and its button disables too).
    if (retryToggleInFlightRef.current) return;
    // Never start during a pull-to-refresh (#10): the refresh bumps the
    // generation once at its start and drops extras on success, so a page
    // fetched at the pre-refresh offset would either be silently deleted
    // by that drop or append past a missing middle page (then stall).
    if (refreshingRef.current) return;
    loadingMoreRef.current = true;
    loadMoreTokenRef.current += 1;
    const myToken = loadMoreTokenRef.current;
    const generationAtCall = paginationGenerationRef.current;
    const epochAtCall = useCredentialStore.getState().epoch;
    const wipeGenerationAtCall = currentWipeGeneration();
    const baseLength = all.length;
    // Bind the fetch to a credential guard (#8/#22): without a signal the
    // client replays the pinned credential across backoff retries for up
    // to ~60s after a wipe/disconnect/swap.
    const guard = credentialWriteGuard();
    setLoadingMore(true);
    setLoadMoreError(null);
    setLoadMoreStalled(false);
    try {
      const page = await fetchByokCredentials(
        { offset: baseLength, limit: BYOK_PAGE_SIZE },
        guard.signal
      );
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (!isWipeGenerationCurrent(wipeGenerationAtCall)) return;
      if (paginationGenerationRef.current !== generationAtCall) return;
      const rows = page.data ?? [];
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const known = new Set(all.map((credential) => credential.id));
      const fresh: ByokCredential[] = [];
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
        // the shortfall behind "no further credentials" (#6).
        const knownTotal = page.totalCount ?? fetchedTotal;
        if (knownTotal !== null && knownTotal <= baseLength + fresh.length) {
          setLoadMoreExhausted(true);
        } else {
          setLoadMoreStalled(true);
        }
      } else {
        // Dedupe INSIDE the functional append (#7), against the extras as
        // they are now — not only against `all` captured at press: if the
        // restore walk appended this page first, the stale-closure check
        // above would let it straight through a second time.
        setExtraCredentials((current) => {
          const existing = new Set(current.map((credential) => credential.id));
          return [...current, ...fresh.filter((row) => !existing.has(row.id))];
        });
        setExtrasFetchUpdatedAt(Date.now());
        say(`${credentialCountLabel(baseLength + fresh.length)} shown`);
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
  }, [all, fetchedTotal, say]);

  /**
   * Pull-to-refresh refetches everything the screen reads — credentials,
   * workspaces (scope names) and the provider catalogue (provider names) —
   * not just the headline list, so the "Updated" stamp never claims
   * freshness for names it did not re-read. Extra pages are dropped; the
   * refreshed first page plus Load more rebuilds the fetched set.
   */
  // Single-flight pull-to-refresh (#9): a synchronous ref (declared with
  // the pagination refs above), set before any await, so a second press
  // (the stalled-state footer Refresh is enabled even mid-refresh) can
  // never snapshot/clear a second time or race the first refresh's settle.
  const handleRefresh = useCallback(async () => {
    if (refreshingRef.current) return;
    // Server Retry-After gate (#13): every pull path that lands here (the
    // Screen pull, the list pull, the stalled-state footer Refresh)
    // re-firing inside its named window earns a fresh full-length 429.
    // The controls also disable via `refreshDisabledUntil`; this is the
    // correctness layer for the paths that can still invoke it.
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) return;
    refreshingRef.current = true;
    // Bumping the generation still invalidates any in-flight Load-more page
    // fetched against the pre-refresh offset (#17) — but the loaded pages
    // themselves are NOT cleared up front (#9): clearing dropped the list
    // to page 1 for the whole refresh (counts flap, scroll clamps, rows
    // remount), and a blind snapshot restore on failure then stomped
    // mid-refresh deletes/toggles/appends. The merge already dedupes by
    // id with the fresh page winning, so keeping extras through the
    // refetch is safe: on success they are dropped below, on failure
    // everything simply stays as it currently is — including anything a
    // mid-window mutation changed, which is exactly right.
    paginationGenerationRef.current += 1;
    const epochAtStart = useCredentialStore.getState().epoch;
    const updatedAtAtStart = query.dataUpdatedAt;
    setRefreshing(true);
    try {
      // Record the credentials refetch's own outcome before racing it
      // against pause: a paused/never-resolved refetch leaves this false
      // (not succeeded), a resolved-with-error result records isSuccess
      // false, and only a genuine success records true. Mutation writes
      // to the cache during the window cannot forge it (#13).
      let refetchSucceeded = false;
      let refetchDataUpdatedAt: number | null = null;
      const trackedCredentialsRefetch = refetchCredentials()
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
      // Secondary reads are stale-gated (#8, the guardrails pattern):
      // workspaces (5m) and the public provider catalogue (60m) must not
      // re-download on every pull when their own staleTime has not lapsed
      // — a manual refetch bypasses staleTime entirely. Only the headline
      // credentials refetch above is unconditional (the explicit gesture).
      const secondaryStale = (queryKey: readonly unknown[], staleMs: number): boolean => {
        const state = queryClient.getQueryState(queryKey);
        return (
          state === undefined ||
          state.dataUpdatedAt === 0 ||
          Date.now() - state.dataUpdatedAt > staleMs
        );
      };
      await settleOrPaused(queryClient, [
        trackedCredentialsRefetch,
        ...(secondaryStale(['workspaces', tier ?? 'none', epochAtStart], WORKSPACES_STALE_TIME)
          ? [refetchWorkspaces()]
          : []),
        ...(secondaryStale(['providers', 'public'], PROVIDERS_STALE_TIME_MS)
          ? [refetchProviders()]
          : []),
      ]);
      const landed = queryClient
        .getQueryCache()
        .find({ queryKey: ['byok', tier ?? 'none', epochAtStart], exact: true });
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
        // generation bump (#10) invalidates any Load-more page that
        // captured the generation after the start-of-refresh bump, so a
        // late landing cannot append onto the page-1-only list.
        paginationGenerationRef.current += 1;
        setExtraCredentials([]);
        setFetchedTotal(null);
        setLoadMoreExhausted(false);
        setLoadMoreError(null);
        setLoadMoreStalled(false);
        // The refresh re-read the authoritative toggle state (#11): a
        // retained failure notice ("still shows the previous state") and
        // its Retry premise are no longer true. Delete errors are NOT
        // cleared — a refresh does not retry a delete.
        setFailedToggleId(null);
        lastToggleRef.current = null;
        resetUpdate();
      }
      // On failure keep everything: extras were never cleared, so there is
      // no snapshot to restore and nothing to stomp.
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [
    queryClient,
    refetchCredentials,
    refetchProviders,
    refetchWorkspaces,
    query.dataUpdatedAt,
    query.error,
    tier,
    resetUpdate,
  ]);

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
      // Capture the invoker for the sheet's returnFocus (#0) — the row's
      // Delete button node, plus the label its own accessibility name
      // reads, so Android's dismissal announcement names the same control.
      deleteInvokerIdRef.current = credential.id;
      deleteReturnFocusRef.current = deleteInvokerNodesRef.current.get(credential.id) ?? null;
      const providerName = providerTitle(credential, providerNames);
      const rowName = credential.name?.trim() || providerName;
      const subject = `${rowName}${rowName !== providerName ? `, ${providerName}` : ''}${credential.label ? `, key ${credential.label}` : ''}`;
      setDeleteInvokerLabel(`Delete ${subject}`);
      setPendingDelete(credential);
    },
    [providerNames, resetRemove]
  );

  // The one credential id whose toggle is in flight, resolved once here so
  // `renderItem` (and the memoized rows) only re-render for the row whose
  // busy state actually flipped, not for every row on every toggle.
  const pendingToggleId = updateIsPending ? (updateVariables?.id ?? null) : null;
  const toggleError = updateError ? toApiError(updateError) : null;
  const workspacesKnown = workspacesQuery.data !== undefined;

  const renderItem: ListRenderItem<ByokCredential> = useCallback(
    ({ item }) => {
      const providerName = providerTitle(item, providerNames);
      const scope = scopeLabel(item, workspaceNames, workspacesKnown);
      return (
        <CredentialRow
          credential={item}
          providerName={providerName}
          name={item.name?.trim() || providerName}
          scopeValue={scope.value}
          scopeDetail={scope.detail}
          // Any toggle flight — or a row-restore walk (#15) — disables
          // every row's Enable/Disable; the facts block above stays
          // memo-isolated from this broadcast (#11).
          togglePending={updateIsPending || retryToggleInProgress}
          toggleFailure={
            failedToggleId === item.id && toggleError
              ? { error: toggleError, onRetry: retryToggle, retrying: retryToggleInProgress }
              : null
          }
          busy={pendingToggleId === item.id}
          onToggleDisabled={handleToggleDisabled}
          onDelete={confirmDelete}
          registerDeleteInvoker={registerDeleteInvoker}
          registerToggleInvoker={registerToggleInvoker}
        />
      );
    },
    [
      providerNames,
      workspaceNames,
      workspacesKnown,
      pendingToggleId,
      updateIsPending,
      retryToggleInProgress,
      failedToggleId,
      toggleError,
      retryToggle,
      handleToggleDisabled,
      confirmDelete,
      registerDeleteInvoker,
      registerToggleInvoker,
    ]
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
  // No server total at all (neither headline fetch reported one): the loaded
  // rows are a shown subset, not the account total — the same honesty rule
  // as the shortfall above, without a page-full signal to offer Load more
  // against (neither headline fetch sends a limit). Mirrors guardrails.
  const totalUnknown = totalCredentials === null;
  // Reported-order honesty (#5): the display sorts by reported `sort_order`
  // only, and the runtime fallback hold-back is not verified to be encoded
  // there — so the header must not claim this is try order. Qualified when
  // any row's order is unreported.
  const anySortOrderUnreported = all.some((credential) => credential.sort_order == null);
  // Shortfall qualifier (#4): attaches to a noun — "2 disabled shown",
  // never the ungrammatical "2 disabled of those shown". The first segment
  // already carries the account total while short.
  const shownQualifier = hasShortfall || totalUnknown ? ' shown' : '';
  const headerSummary = [
    totalUnknown
      ? `${all.length} ${all.length === 1 ? 'credential' : 'credentials'} shown`
      : hasShortfall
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

  // Stable primitives for the memoized list slots below: depending on the
  // whole query objects (fresh identities every render) would rebuild the
  // header/footer elements — and re-render the list chrome — on every
  // screen render, e.g. behind the create-sheet animation.
  const queryIsPending = query.isPending;
  const queryIsError = query.isError;
  const queryHasData = query.data !== undefined;
  const queryIsFetching = query.isFetching;
  const queryFetchStatus = query.fetchStatus;
  const queryDataUpdatedAt = query.dataUpdatedAt;
  // Same busy/paused primitives for the name reads' PartialNotices (#14):
  // their retry must not look tappable while its read is in flight or
  // paused offline.
  const workspacesIsFetching = workspacesQuery.isFetching;
  const workspacesFetchStatus = workspacesQuery.fetchStatus;
  const providersIsFetching = providersQuery.isFetching;
  const providersFetchStatus = providersQuery.fetchStatus;
  // Merged-list freshness (#13): extras keep their own fetch time; the
  // stamp is the older of page-1 and extras so a page-1 refetch cannot
  // claim just-updated for rows it never re-read.
  const extrasOlder =
    extraCredentials.length > 0 &&
    extrasFetchUpdatedAt !== null &&
    queryDataUpdatedAt > extrasFetchUpdatedAt;
  const mergedUpdatedAt =
    extrasOlder && extrasFetchUpdatedAt !== null
      ? Math.min(queryDataUpdatedAt, extrasFetchUpdatedAt)
      : queryDataUpdatedAt;
  const queryError = query.error as ApiError | null;
  // Retry-After wiring (#13): the headline wait disables the Screen pull
  // (web pill + published state for the list's own control) and each
  // header PartialNotice's retry counts down its own read's wait.
  const refreshDisabledUntil = queryError?.retryAfterUntil || undefined;
  const workspacesRetryAfterUntil = workspacesQuery.error
    ? toApiError(workspacesQuery.error).retryAfterUntil || undefined
    : undefined;
  const providersRetryAfterUntil = providersQuery.error
    ? toApiError(providersQuery.error).retryAfterUntil || undefined
    : undefined;
  const allLength = all.length;
  const visibleLength = visible.length;
  // Loaded-empty: the EmptyState carries the sole primary CTA, so the
  // pinned block hides its Add button in exactly that state.
  const showHeaderCreate = !(
    !queryIsPending &&
    allLength === 0 &&
    !(queryIsError && !queryHasData)
  );
  // Cached-but-failed name refetches are NOT silent (#18): the notice
  // fires on `isError` regardless of retained cache, mirroring the counts
  // notice — the freshness stamp must never claim names were re-read when
  // the refetch that would have re-read them failed.
  const workspacesFailed = workspacesQuery.isError;
  const providersFailed = providersQuery.isError;
  const workspacesFailedCached = workspacesFailed && workspacesQuery.data !== undefined;
  const providersFailedCached = providersFailed && providersQuery.data !== undefined;
  const failedToggleRowGone =
    toggleError !== null &&
    failedToggleId !== null &&
    !all.some((credential) => credential.id === failedToggleId);
  const listRefreshing = refreshing || (query.isRefetching && !query.isPending);

  // The scrolling header (#1): the pinned block above the FlatList carries
  // the title, summary, Add CTA and provider filter; the intro Notice and
  // Disclosure live here, below that pinned block, so the CTA stays in the
  // first fold instead of under them.
  // The pinned educational block is suppressed while the first page is
  // pending or nothing is visible (#0): on a small phone it buried the
  // first credential — and below the fold, worse, the filtered-empty
  // "Clear filter" recovery — under ~200dp of intro copy. The
  // unrestricted/shortfall/partial notices below stay: they are state,
  // not education.
  const showIntroBlock = !queryIsPending && visibleLength > 0;
  // List chrome gate (#1): the ordering heading and ordering footnote
  // describe a list — on the empty/error states there is none, so they
  // must not render under the empty/error message (the guardrails gate).
  const showListChrome = visibleLength > 0 && !queryIsPending && !(queryIsError && !queryHasData);
  const listHeader = useMemo(
    () => (
      <View style={styles.header}>
        {showIntroBlock ? (
          <>
            <Notice
              tone="info"
              title="Your provider keys, held by OpenRouter"
              body="An upstream provider's own key that OpenRouter calls with — encrypted at rest, never returned by any route, and billed by the provider to your account there, not drawn from your OpenRouter credit."
            />
            <Disclosure>
              <Text variant="caption" tone="secondary">
                Providers include OpenAI, Anthropic and Google. This app can only ever show a masked
                snippet of a credential, and Usage shows this spend separately from your credit
                balance.
              </Text>
            </Disclosure>
          </>
        ) : null}

        {unrestrictedCount > 0 && !queryIsPending ? (
          <Notice
            tone="warning"
            title={`${unrestrictedCount} ${unrestrictTitle(unrestrictedCount, hasShortfall)}`}
            body={`With no allowlist${
              enabledUnrestrictedGlobalCount > 0
                ? ' — enabled global credentials can be spent by any key that can reach them, for any user, on any model'
                : ''
            }${
              enabledUnrestrictedWorkspaceCount > 0
                ? ' — enabled workspace-scoped credentials can be spent by any key in their workspace, for any user, on any model'
                : ''
            }${
              enabledUnrestrictedCount === 0
                ? ' — every unrestricted credential is currently disabled, so no key can spend any of them until enabled'
                : ''
            }. The allowlists are set at openrouter.ai/settings/integrations; this app shows them but does not edit them.`}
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

        {showListChrome ? (
          <SectionHeader
            title={
              anySortOrderUnreported
                ? 'Credentials by reported order — some order not reported'
                : 'Credentials by reported order'
            }
          />
        ) : null}

        {queryIsError && queryHasData ? (
          <PartialNotice
            failedCount={1}
            noun="refresh"
            retryAccessibilityLabel="Retry credentials"
            paused={queryFetchStatus === 'paused'}
            busy={queryIsFetching}
            disabledUntil={queryError?.retryAfterUntil}
            onRetry={() => {
              if (queryError && retryAfterRemainingMs(queryError) > 0) return;
              void refetchCredentials();
            }}
          />
        ) : null}

        {workspacesFailed ? (
          <PartialNotice
            failedCount={1}
            phrase={
              workspacesFailedCached
                ? 'Workspace names failed to refresh — showing cached names'
                : 'Workspace names failed to load — scopes shown as not loaded yet'
            }
            retryAccessibilityLabel="Retry workspace names"
            paused={workspacesFetchStatus === 'paused'}
            busy={workspacesIsFetching}
            disabledUntil={workspacesRetryAfterUntil}
            onRetry={() => {
              if (workspacesRetryAfterUntil !== undefined && workspacesRetryAfterUntil > Date.now())
                return;
              void refetchWorkspaces();
            }}
          />
        ) : null}

        {providersFailed ? (
          <PartialNotice
            failedCount={1}
            phrase={
              providersFailedCached
                ? 'Provider names failed to refresh — showing cached names'
                : 'Provider names failed to load — showing short provider codes'
            }
            retryAccessibilityLabel="Retry provider names"
            paused={providersFetchStatus === 'paused'}
            busy={providersIsFetching}
            disabledUntil={providersRetryAfterUntil}
            onRetry={() => {
              if (providersRetryAfterUntil !== undefined && providersRetryAfterUntil > Date.now())
                return;
              void refetchProviders();
            }}
          />
        ) : null}
      </View>
    ),
    [
      queryIsPending,
      queryIsError,
      queryHasData,
      refetchCredentials,
      showIntroBlock,
      unrestrictedCount,
      enabledUnrestrictedGlobalCount,
      enabledUnrestrictedWorkspaceCount,
      enabledUnrestrictedCount,
      hasShortfall,
      totalCredentials,
      allLength,
      workspacesFailed,
      workspacesFailedCached,
      providersFailed,
      providersFailedCached,
      refetchWorkspaces,
      refetchProviders,
      queryFetchStatus,
      queryIsFetching,
      workspacesFetchStatus,
      workspacesIsFetching,
      providersFetchStatus,
      providersIsFetching,
      anySortOrderUnreported,
      showListChrome,
      queryError,
      workspacesRetryAfterUntil,
      providersRetryAfterUntil,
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
            paused={queryFetchStatus === 'paused'}
          />
        ) : (
          <CredentialCardSkeletons count={2} />
        )
      ) : queryIsError && !queryHasData ? (
        <ErrorState
          error={queryError as ApiError}
          onRetry={() => {
            // Direct-refetch retry gate (#13): ErrorState counts the wait
            // down on its own button, but a programmatic/voice-control
            // activation must not bypass the server-named window either.
            if (queryError && retryAfterRemainingMs(queryError) > 0) return;
            void refetchCredentials();
          }}
          busy={queryIsFetching}
          paused={queryFetchStatus === 'paused'}
        />
      ) : allLength === 0 ? (
        <EmptyState
          title="No provider credentials"
          body="Adding one lets OpenRouter call that provider using your own key, so requests to it are billed by the provider instead of drawing down OpenRouter credit. It is entirely optional — everything else in this app works without it."
          action={
            <Button
              ref={createInvokerRef}
              label="Add a credential"
              onPress={() => setCreating(true)}
              leading={<Icon name="add" size={16} />}
            />
          }
        />
      ) : visibleLength === 0 ? (
        <EmptyState
          compact
          title={`Nothing for ${filter ? (providerNames.get(filter) ?? filter) : 'this provider'}`}
          body={
            hasShortfall || totalUnknown
              ? 'Clear the filter to see every credential shown so far. More exist on the account than are loaded here.'
              : 'Clear the filter to see every credential on the account.'
          }
          action={
            <Button
              label="Clear filter"
              variant="secondary"
              size="sm"
              onPress={handleClearFilter}
            />
          }
        />
      ) : null,
    [
      queryIsPending,
      offlinePending,
      queryIsFetching,
      queryFetchStatus,
      refetchCredentials,
      queryIsError,
      queryHasData,
      queryError,
      allLength,
      visibleLength,
      filter,
      providerNames,
      hasShortfall,
      totalUnknown,
      handleClearFilter,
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
              <>
                {loadMoreStalled ? (
                  <Text variant="caption" tone="tertiary">
                    {"Load more didn't return new credentials — refresh to reconcile."}
                  </Text>
                ) : null}
                <Button
                  label="Load more credentials"
                  variant="secondary"
                  block
                  loading={loadingMore}
                  disabled={loadingMore || retryToggleInProgress || refreshing}
                  onPress={() => void loadMoreCredentials()}
                  accessibilityHint="Fetches the next page of credentials from OpenRouter"
                />
                {loadMoreStalled ? (
                  <Button
                    label="Refresh credentials"
                    variant="secondary"
                    size="sm"
                    disabled={refreshing}
                    loading={refreshing}
                    onPress={() => void handleRefresh()}
                    style={{ alignSelf: 'flex-start' }}
                    accessibilityHint="Refetches the first page so the list reconciles with the account"
                  />
                ) : null}
              </>
            ) : (
              <Text variant="caption" tone="tertiary">
                OpenRouter returned no further credentials.
              </Text>
            )}
          </View>
        ) : null}

        <View style={{ gap: theme.spacing.sm }}>
          {showListChrome ? (
            <Text variant="caption" tone="tertiary">
              Sorted by reported sort order, lowest first. At runtime OpenRouter tries non-fallback
              credentials before fallback ones for the same provider — the display order does not by
              itself prove that sequence. Reordering is done in the web app.
            </Text>
          ) : null}
          <Button
            label="Open BYOK settings"
            variant="secondary"
            size="sm"
            onPress={() =>
              void openExternalOrSay(BYOK_SETTINGS_URL, say, 'openrouter.ai/settings/integrations')
            }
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
      loadMoreStalled,
      loadingMore,
      retryToggleInProgress,
      refreshing,
      loadMoreCredentials,
      handleRefresh,
      say,
      showListChrome,
    ]
  );

  const byokRefreshControl = useMemo(
    () => (
      <ByokRefreshControl
        refreshing={listRefreshing}
        onRefresh={() => void handleRefresh()}
        title={mergedUpdatedAt ? formatLastUpdated(mergedUpdatedAt) : undefined}
      />
    ),
    [listRefreshing, handleRefresh, mergedUpdatedAt]
  );

  // Raw settled-checking triple (#16): `useCredentialPending` requires
  // `error === null`, so gating on pending+error was dead — a failed first
  // probe fell through to the false Management gate with no retry. Keys/
  // Workspaces already key off this shape.
  if (credentialStatus === 'checking' && !credentialHasProfile && credentialError) {
    return (
      <Screen
        testID="byok-screen"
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
      <Screen testID="byok-screen">
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="title1" accessibilityRole="header">
            BYOK credentials
          </Text>
        </View>
        <CredentialCardSkeletons count={2} />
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
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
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
      refreshTitle={mergedUpdatedAt ? formatLastUpdated(mergedUpdatedAt) : undefined}
      refreshDisabledUntil={refreshDisabledUntil}
      refreshing={refreshing || (query.isRefetching && !query.isPending)}
    >
      {/* Pinned above the list, outside it (#1): over a long list a CTA or
          filter inside the list header scrolls away and can only be reached
          by scrolling back to the top — the Keys pinnedCreate precedent. */}
      <View testID="byok-pinned" style={[styles.pinned, { paddingTop: theme.spacing.sm }]}>
        <View style={{ gap: theme.spacing.xs }}>
          <Text
            ref={screenTitleRef}
            variant="title1"
            accessibilityRole="header"
            {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
          >
            BYOK credentials
          </Text>
          <Text variant="caption" tone="tertiary" tabular>
            {offlinePending
              ? 'Offline — credentials not loaded yet'
              : queryIsPending
                ? 'Loading credentials…'
                : queryIsError && !queryHasData
                  ? 'Could not load credentials — the account total is not known yet'
                  : headerSummary}
          </Text>
          <FreshnessNote
            timestamp={mergedUpdatedAt || null}
            suffix={extrasOlder ? ' · some rows loaded earlier' : ''}
            error={queryHasData && queryIsError ? (queryError as ApiError) : null}
          />
        </View>

        {showHeaderCreate ? (
          <Button
            ref={createInvokerRef}
            label="Add a credential"
            block
            onPress={() => setCreating(true)}
            leading={<Icon name="add" size={18} />}
            accessibilityHint="Opens a provider picker, then a form that warns the key cannot be read back"
          />
        ) : null}

        {failedToggleRowGone && toggleError ? (
          <View style={{ gap: theme.spacing.sm }}>
            {/* Row-gone copy (#10): this credential was loaded from a later
                page and dropped on failure — there is no previous state on
                screen to point at, and Retry reloads the row before
                replaying the toggle. */}
            <Notice
              tone="danger"
              alert
              title="Couldn't change this credential"
              body={`${toggleError.message} This credential was loaded from a later page and is no longer shown. Retry reloads it before applying the change again.`}
            />
            {toggleError.retryable ? (
              <Button
                label="Retry"
                variant="secondary"
                size="sm"
                onPress={retryToggle}
                disabled={retryToggleInProgress}
                loading={retryToggleInProgress}
                style={{ alignSelf: 'flex-start' }}
                accessibilityHint="Reloads the credential, then tries the same enable or disable again"
              />
            ) : null}
          </View>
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
                pillIndex={0}
                label={`All · ${allLength}`}
                selected={filter === null}
                // Fallback tab stop (#10): while the selected slug is
                // orphaned (its last credential just went away, before the
                // clearing effect lands) All stays the one tabbable pill,
                // so the web radiogroup never has zero tab stops.
                tabbable={filter === null || filterOrphaned}
                pillRef={registerFilterPill}
                onWebKeyDown={onFilterPillKeyDown}
                onPress={selectFilterPill}
                accessibilityLabel={`All providers, ${credentialCountLabel(allLength)}${hasShortfall ? ` shown, of ${totalCredentials} total` : totalUnknown ? ' shown' : ''}`}
              />
              {presentProviders.map((slug, pillIndex) => (
                <FilterPill
                  key={slug}
                  pillIndex={pillIndex + 1}
                  label={`${providerNames.get(slug) ?? slug} · ${providerCounts.get(slug) ?? 0}`}
                  selected={filter === slug}
                  tabbable={filter === slug}
                  pillRef={registerFilterPill}
                  onWebKeyDown={onFilterPillKeyDown}
                  onPress={selectFilterPill}
                  accessibilityLabel={`${providerNames.get(slug) ?? slug}, ${credentialCountLabel(providerCounts.get(slug) ?? 0)}${hasShortfall ? ` shown, of ${totalCredentials} total` : totalUnknown ? ' shown' : ''}`}
                />
              ))}
            </ScrollView>
          </View>
        ) : null}
      </View>

      <FlatList
        testID="byok-list"
        style={styles.flex}
        data={visible}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        ItemSeparatorComponent={ItemSeparator}
        // No `getItemLayout`: rows vary in height by design (flag chips wrap,
        // the allowed-models line wraps, the added date is conditional).
        initialNumToRender={4}
        maxToRenderPerBatch={4}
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
        returnFocus={{ ref: createInvokerRef, label: 'Add a credential' }}
      />

      <Sheet
        visible={pendingDelete !== null}
        onRequestClose={() => {
          if (removeIsPending) return;
          setPendingDelete(null);
        }}
        onBlockedBack={() => say('Please wait — still being sent')}
        returnFocus={{ ref: deleteReturnFocusRef, label: deleteInvokerLabel }}
        onDismiss={() => {
          // Invoker return already ran (Sheet chains returnFocus before
          // onDismiss): only fall back to the title when the invoker row
          // is gone — deleted (see finishDelete) or unmounted meanwhile.
          const invokerId = deleteInvokerIdRef.current;
          if (!invokerId || !deleteInvokerNodesRef.current.get(invokerId)) {
            focusScreenTitle();
          }
        }}
        dismissible={!removeIsPending}
        title={
          pendingDelete
            ? `Delete ${deleteSubject(pendingDelete, providerNames, workspaceNames, workspacesKnown)}?`
            : 'Delete credential'
        }
        subtitle="This cannot be undone"
      >
        <View style={{ gap: theme.spacing.lg }}>
          <Notice
            tone="danger"
            title="The stored key material is wiped"
            body="Deleting a BYOK credential removes it and destroys the encrypted copy of the provider key OpenRouter holds. Because the key is never returned by any route, there is no way to recover it afterwards — you would have to paste a fresh key in from the provider's own dashboard."
          />
          {pendingDelete && pendingDelete.disabled === true ? (
            <Notice
              tone="info"
              title="Deleting a disabled credential changes no routing"
              body="This credential is already disabled, so no workspace can currently use it and no requests are routed through it. Deleting it only wipes the stored key material above."
            />
          ) : pendingDelete &&
            (pendingDelete.is_required === true || pendingDelete.is_byok_only === true) ? (
            <Notice
              tone="warning"
              title="Requests will start failing, not switching"
              body="Unless another credential covers the same provider, requests routed to it will error rather than quietly falling back to OpenRouter credit."
            />
          ) : pendingDelete &&
            (pendingDelete.is_required == null || pendingDelete.is_byok_only == null) ? (
            // Unreported flags (#7): the schema admits nullish required/
            // byok-only, and this screen elsewhere refuses to guess from
            // null — so the decision point must not definitively predict
            // credit fallback (or failure) for an unreported credential.
            // Definite credit copy below is reserved for explicit `false`
            // on both flags. (A nullish `disabled` also lands here, never
            // in the definite no-routing branch above, which requires
            // `disabled === true`.)
            <Notice
              tone="warning"
              title="We can't tell how requests will be routed"
              body="This credential's required and BYOK-only status wasn't reported, so we can't say here whether requests would fail or fall back to OpenRouter credit after deletion. Manage its routing at openrouter.ai/settings/integrations if that matters."
            />
          ) : (
            <Notice
              tone="info"
              title="Requests will route via OpenRouter credit"
              body="Unless another credential covers the same provider, requests for this provider will go through OpenRouter and be billed to your OpenRouter credit instead."
            />
          )}
          {pendingDelete ? (
            <Text variant="body" tone="secondary">
              {deleteScopeLine(pendingDelete, workspaceNames, workspacesKnown)}
            </Text>
          ) : null}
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
  if (count === 1) {
    return qualified ? 'of the credentials shown has no allowlist' : 'credential has no allowlist';
  }
  return qualified
    ? 'of those shown credentials have no allowlist'
    : 'credentials have no allowlist';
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
  // between the reported-order header and the first card.
  header: { paddingTop: Spacing.sm, paddingBottom: Spacing.xl, gap: Spacing.xl },
  // The pinned block mirrors the list's 640 cap so the CTA/filter align
  // with the cards on tablet/web (the Keys pinnedCreate precedent).
  pinned: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.sm,
    gap: Spacing.md,
  },
  footer: { paddingTop: Spacing.xl, gap: Spacing.xl },
  separator: { height: Spacing.sm },
  pill: { justifyContent: 'center' },
  // Vertical padding (#3): a focused pill's 2px outline is drawn outside
  // its box; with the pill filling the rail height the top/bottom strokes
  // fell outside the ScrollView's clip and read as stray bars on web.
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingRight: 8,
    paddingVertical: 4,
  },
  // Keys bases (#0): 112 + 12 gap + 168 = 292pt minimum, fits the 328pt
  // sheet body at 360dp on one line — the old 132+12+200=344 wrapped the
  // primary below Cancel on every ≤375pt device.
  sheetActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  sheetButton: { flexGrow: 1, flexShrink: 1, flexBasis: 112 },
  sheetButtonWide: { flexBasis: 168 },
  providerButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    gap: Spacing.sm,
  },
  flagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  restrictionRow: { paddingBottom: 10, gap: 2 },
  rowActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  rowFailure: { gap: Spacing.sm },
});
