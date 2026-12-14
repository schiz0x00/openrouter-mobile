/**
 * Models tab — the public catalog.
 *
 * This screen is deliberately *not* gated. `GET /api/v1/models` is public, so
 * the catalog is the one surface that works before the user has connected
 * anything, and it is the surface that tells them what they would be spending
 * money on. Hiding it behind a credential would be the wrong trade; saying so
 * plainly at the top is the right one.
 *
 * Two decisions worth stating:
 *
 *   - **Price is the point.** Every row carries a per-million-token figure
 *     derived from the string per-token decimals, because that is the only
 *     number someone comparing models actually wants. A model whose pricing
 *     comes back as the `-1` sentinel renders "Not priced" — never "$0.00",
 *     which would be a lie in the one direction that costs real money.
 *   - **The catalog is large** (458 models on 2026-09-28 and growing), so this
 *     is a real `FlatList`, not a `ScrollView` of everything. Filtering and
 *     sorting both run over the full array but only the visible window mounts.
 *
 * The search and sort controls are *pinned* above that list rather than living
 * in its header: with several hundred rows, a header search scrolls away after
 * a few screens and can only be reached by scrolling all the way back, and a
 * sort applied mid-list used to strand the reader halfway down a reordered
 * catalog. Pinning the compact search+sort block (and returning to the top on
 * sort, clear, submit and a settled search change) keeps the primary catalog
 * interaction always at hand. The screen title leads that pinned block, so
 * the heading is the first stop on every tab state; the explainer and the
 * column header still scroll with the list.
 */

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import React, {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  FlatList,
  InteractionManager,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  TextInput,
  View,
  type ViewToken,
} from 'react-native';

import { VendorLogo } from '../../components/VendorLogo';
import { RowChevron } from '../../components/ui/Icon';
import { useDisplayFontScale } from '../../components/ui/useDisplayFontScale';
import {
  Button,
  EmptyState,
  ErrorState,
  Screen,
  ScreenTitle,
  Skeleton,
  SkeletonPulse,
  Text,
  TextField,
  announce,
  isOfflinePending,
  useScaledLineHeight,
  useScreenInsets,
} from '../../components/ui';
import { FreshnessNote } from '../../components/FreshnessNote';
import { useScreenRefreshDisabled } from '../../components/ui/Screen';
import {
  queryKeys,
  settleOrPaused,
  useProviderIconsWithMeta,
  useModels,
} from '../../hooks/queries';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import { subscribeWipeGeneration } from '../../lib/storage/clearAll';
import { useCredentialEpoch } from '../../state/credential';
import { useIsOnline, useTabFocused, useTabWarm } from '../../hooks/useTabWarm';
import type { ProviderIconMap } from '../../lib/catalog/vendorLogos';
import type { Model } from '../../lib/api/schemas';
import { formatLastUpdated } from '../../lib/format/dates';
import { formatInteger, formatPricePer1M, formatTokens } from '../../lib/format/numbers';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import { Spacing, type Theme } from '../../theme/tokens';

type SortKey = 'name' | 'context' | 'price' | 'newest';

const SORT_OPTIONS: readonly { key: SortKey; label: string; hint: string }[] = [
  { key: 'name', label: 'Name', hint: 'Sorted alphabetically by model name' },
  {
    key: 'context',
    label: 'Context',
    hint: 'Sorted by context window, largest first; models without a known context last',
  },
  {
    key: 'price',
    label: 'Price',
    hint: 'Sorted by input and output price per million tokens, cheapest first; models without a complete price last',
  },
  {
    key: 'newest',
    label: 'Newest',
    hint: 'Sorted by date added, newest first; models without a date last',
  },
];

/**
 * Pause after the last keystroke before the result count is announced to
 * assistive technology (a11y-platform#9). Announcing per keystroke would talk
 * over the reader; never announcing left VoiceOver users with no confirmation
 * of what the search returned. Half a second is a typing pause, not a timer
 * firefight with the deferred filter.
 */
const ANNOUNCE_DEBOUNCE_MS = 500;

/**
 * The fixed width of the right-aligned price column. Fixed — rather than
 * content-sized — so the in/out figures line up in one tabular column down
 * the catalog, and so the name column takes whatever space remains. The pair
 * is stacked (`In $x` over `Out $y`). At the default type size ~92dp fits
 * each line; at large Dynamic Type the column scales with the font (see
 * `priceColumnWidthForFontScale`) and the name wraps to however many lines
 * it needs, so a figure never truncates and the row simply grows. (The
 * previous single-line `$x / $y` needed a 144dp column that crushed the
 * name to ~96dp on a 360dp phone.)
 */
const PRICE_COLUMN_WIDTH = 92;

/**
 * The price-column width for a font scale: the base 92dp below the
 * large-type threshold, scaled by the font scale at/above it — the same
 * `PixelRatio.getFontScale() >= 1.3` precedent `Segmented` uses for
 * wrapping. A four-figure rate at 1.3x (`In $1,000.00`, ~103dp of glyphs)
 * overflows a flat 92dp box, and at 2x even an ordinary `$15.00` does, so
 * the column — not the figure — gives way. Capped at 150dp (mirroring the
 * detail screen's 168 cap): past that the figures wrap rather than the
 * column swallowing the name column on a narrow phone at AX3+.
 */
export function priceColumnWidthForFontScale(fontScale: number): number {
  return fontScale >= 1.3
    ? Math.min(150, Math.ceil(PRICE_COLUMN_WIDTH * fontScale))
    : PRICE_COLUMN_WIDTH;
}

/** Module-scope key extractor (stable identity — see the FlatList memo note). */
function modelKeyExtractor(item: Model): string {
  return item.id;
}

/**
 * Bound the search echo shown in the no-match empty-state title: the needle
 * is capped at input (`maxLength`), but a 256-char paste still makes a
 * megabyte-scale spoken/visual title on a low-end phone. ~80 chars + ellipsis.
 */
export function truncatedSearchEcho(search: string): string {
  const trimmed = search.trim();
  return trimmed.length > 80 ? `${trimmed.slice(0, 79)}…` : trimmed;
}

/** Shared empty haystack index, used until the first search builds a real one. */
const EMPTY_SEARCH_INDEX: ReadonlyMap<string, string> = new Map();

/**
 * The vendor tile's size, token-derived (32 + 4) so the separator inset below
 * and the tile itself cannot drift apart: the tile a row renders is exactly
 * the tile the separator measures past.
 */
const LOGO_SIZE = Spacing.xxxl + Spacing.xs;

/** Where a row's text column starts: gutter + tile + row gap. */
const TEXT_COLUMN_INSET = Spacing.lg + LOGO_SIZE + Spacing.md;

/* ------------------------------------------------- shared model helpers --
 *
 * These live here and are imported by `model/[id].tsx` so the list and the
 * detail can never disagree about what a price is. The list is the canonical
 * home because it is the one that has to reason about "not priced" 458 times.
 */

/** `author/slug` -> `author`. Ids without a slash (rare) are their own vendor. */
export function vendorOf(id: string): string {
  const head = id.split('/')[0];
  return head && head.length > 0 ? head : id;
}

/** The `:free` variant of a model, which OpenRouter prices at zero. */
export function isFreeVariant(id: string): boolean {
  return id.endsWith(':free');
}

/**
 * Whether a catalog row's id is one the rest of the app can actually use:
 * the same validation `encodeModelId` enforces in `lib/api/openrouter`
 * (`isSafeIdentifier`) — non-empty and whitespace-free, bounded in length,
 * and no empty or dot (`'.'`/`'..'`) slash segments. Mirrored here, as
 * `model/[id].tsx` mirrors it, so the list drops exactly the rows the
 * fetch/navigation path would reject rather than rendering a tappable row
 * whose detail can never load. A persisted catalog written before the
 * schema isolated such rows is the other way in, and this filter is the
 * last line for those too.
 */
/**
 * Whether a string is well-formed UTF-16 (no unpaired surrogates). A lone
 * surrogate passes every character-class check in `isCatalogModelId` below,
 * then throws `URIError: URI malformed` the first time anything percent-
 * encodes it — expo-router building the detail href on tap, or
 * `modelPageUrl` on the detail screen — so a hostile/corrupted catalog id
 * carrying one would render as a permanently untappable (or crash-on-
 * render) row. `String.prototype.isWellFormed` (ES2024) where the engine
 * has it, with a surrogate-pair scan as the fallback for older Hermes.
 */
function isWellFormedString(value: string): boolean {
  const candidate = value as string & { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === 'function') return candidate.isWellFormed();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function isCatalogModelId(id: string): boolean {
  // Defence-in-depth: the type says `string`, but a row from an in-memory
  // seed or another writer can carry anything — `typeof` first, so `.split`
  // below never runs on a non-string. The character class mirrors
  // `isSafeIdentifier` in `lib/api/openrouter` exactly, contiguous
  // U+200B–U+200F and U+2060–U+206F ranges included, so an invisible format
  // character drops the row here just as the fetch path rejects it.
  if (typeof id !== 'string' || !id || id.length > 256) return false;
  if (!isWellFormedString(id)) return false;
  if (/[\s\u0000-\u001F\u007F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\\%#?]/.test(id))
    return false;
  return id.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** The rows this list may render: usable ids only (see `isCatalogModelId`). */
export function usableCatalogModels(models: readonly Model[] | null | undefined): Model[] {
  if (!models) return [];
  // Rows themselves are guarded, not only their ids: a `null`/number row
  // from a seed or another writer must drop here instead of throwing on
  // `model.id` (restore revalidation stops these shapes from disk, but
  // in-memory writers bypass it).
  // First-wins dedupe on the id: a duplicate valid id (live server drift,
  // or a schema-valid restored payload) would otherwise key-collide in the
  // list (`keyExtractor=item.id`), inflate the counts, and overwrite the
  // first twin's search haystack in the id-keyed index. `useModel`'s
  // `find()` already takes the first match, so first-wins keeps the list
  // and the detail seed consistent.
  const seen = new Set<string>();
  const usable: Model[] = [];
  for (const model of models) {
    if (model === null || typeof model !== 'object' || !isCatalogModelId(model.id)) continue;
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    usable.push(model);
  }
  return usable;
}

/**
 * The name a row shows (and sorts/announces by): the published name trimmed,
 * or the id when the name is missing *or blank*. `??` alone let `''`/`'  '`
 * through as an empty tappable row — the schema now normalises blank names
 * to absent, but a cached or fixture row can still carry one.
 */
export function modelDisplayName(model: Model): string {
  // `typeof` first, as on the id: a numeric/object `name` from a seed or
  // another writer has no `.trim` — optional chaining on the string type
  // alone still throws `TypeError` on a non-string receiver.
  const name = typeof model.name === 'string' ? model.name.trim() : '';
  return name ? name : model.id;
}

const NAME_COLLATOR = new Intl.Collator(undefined);
export function compareModels(
  a: Model,
  b: Model,
  key: 'name' | 'context' | 'price' | 'newest'
): number {
  const nameOf = modelDisplayName;
  switch (key) {
    case 'name':
      return NAME_COLLATOR.compare(nameOf(a), nameOf(b));
    case 'context':
      return (b.context_length || 0) - (a.context_length || 0);
    case 'price': {
      const pa = blendedPerMillion(a) ?? Number.POSITIVE_INFINITY;
      const pb = blendedPerMillion(b) ?? Number.POSITIVE_INFINITY;
      if (pa === pb) return NAME_COLLATOR.compare(nameOf(a), nameOf(b));
      return pa < pb ? -1 : 1;
    }
    case 'newest':
      return (b.created ?? 0) - (a.created ?? 0);
  }
}

/**
 * Per-million-token price from a per-token USD decimal.
 *
 * `-1` is OpenRouter's "not priced" sentinel and the schema normalises it to
 * `null`; `null` therefore means *unknown*, and callers must render it as such
 * rather than as zero. A returned `0` is a real price — a genuinely free
 * model — and is kept distinct from `null` all the way to the UI. A negative
 * per-token figure (the sentinel, or any bogus negative, reaching here via a
 * seed or another writer) is likewise unknown — never a negative price —
 * mirroring `safePricePerMillion` on the detail screen.
 */
export function pricePerMillion(perToken: number | null | undefined): number | null {
  if (perToken === null || perToken === undefined || !Number.isFinite(perToken) || perToken < 0)
    return null;
  const result = perToken * 1_000_000;
  return Number.isFinite(result) ? result : null;
}

/**
 * Sum of the input and output per-million prices — the routing cost of a turn.
 *
 * `null` unless *both* sides are priced. Substituting `0` for a missing side
 * produced a total that silently omitted it, so a half-priced model reported a
 * plausible-looking blended figure that understated a real turn, and nothing on
 * the row said the other half was unknown.
 */
export function blendedPerMillion(model: Model): number | null {
  const input = pricePerMillion(model.pricing?.prompt);
  const output = pricePerMillion(model.pricing?.completion);
  if (input === null || output === null) return null;
  const sum = input + output;
  return Number.isFinite(sum) ? sum : null;
}

/** `128K`, `1M` — the context window, or an explicit "unknown". */
export function formatContextLength(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
    return 'context unknown';
  }
  return `${formatTokens(tokens)} context`;
}

/**
 * The searchable haystack for one model (keys-models#9): display name, id,
 * vendor, the input/output modalities and the supported parameters — the
 * capability fields the API actually returns and the detail screen renders.
 * No field is invented for search's convenience; a term the route never sent
 * simply matches nothing. Lowercased once per catalog (in the screen's memo),
 * so a keystroke never re-lowercases 458 rows.
 */
function searchHaystack(model: Model): string {
  // Defence-in-depth, as on the detail screen: the schema delivers arrays,
  // but a seed or another writer can hand back a non-array (spreading a
  // number throws) or non-string entries (which would join into the
  // haystack as junk terms). Only string entries of a real array index.
  const stringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  const modalities = [
    ...stringList(model.architecture?.input_modalities),
    ...stringList(model.architecture?.output_modalities),
  ];
  return [
    // Same `typeof` guard as `modelDisplayName`: a non-string name from a
    // seed must index as absent, not throw while building the haystack.
    typeof model.name === 'string' ? model.name.trim() : '',
    model.id,
    vendorOf(model.id),
    ...modalities,
    ...stringList(model.supported_parameters),
  ]
    .join(' ')
    .toLowerCase();
}

/**
 * Return accessibility/DOM focus to a catalog row after the detail pop:
 * iOS `setAccessibilityFocus` on the row's node, web `.focus()`. Android is
 * a no-op for `setAccessibilityFocus` (an empty stub there), so TalkBack is
 * instead told which row it has landed back on by announcement. Mirrors the
 * guardrails/BYOK screens' focus helpers.
 */
function focusRowNode(node: unknown, label: string): void {
  try {
    if (Platform.OS === 'ios') {
      const handle = findNodeHandle(node as never);
      const target = handle ?? node;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else if (Platform.OS === 'web') {
      (node as { focus?: () => void }).focus?.();
    } else {
      announce(label);
    }
  } catch {
    // Focus is best-effort: a detached/recycled node must not throw here.
  }
}

/**
 * The catalog list's pull-to-refresh control, as a descendant of `Screen`.
 *
 * The screen component that returns `<Screen>` sits *outside* the
 * `ScreenRefreshDisabledContext` provider `Screen` renders, so it cannot
 * call `useScreenRefreshDisabled()` itself — the deadline-retired disabled
 * state (the catalog + provider-icons Retry-After wait, retired by
 * `Screen`'s own wake) is only readable inside the tree. This wrapper is
 * that reader: it renders inside `Screen`, gates the native control with
 * the same value the web pill uses, and forwards `children` untouched —
 * on Android RN's `ScrollView` clones the refresh element with the
 * `NativeScrollView` as its child, so dropping `children` would drop the
 * list itself. The spinner uses `textTertiary` for both tints (never the
 * brand accent: a bright spinner on a refresh the user already triggered
 * reads as an error state). Memoized — both the component and the element
 * it returns — so a keystroke-driven parent re-render with unchanged
 * `refreshing`/`onRefresh` props preserves the control's identity instead
 * of churning it per chatty render (the FlatList-chrome concern at the
 * `refreshControl` memo below).
 */
const ModelsRefreshControl = memo(function ModelsRefreshControl({
  refreshing,
  onRefresh,
  children,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  children?: React.ReactNode;
}) {
  const refreshDisabled = useScreenRefreshDisabled();
  const theme = useTheme();
  return useMemo(
    () => (
      <RefreshControl
        refreshing={refreshing}
        onRefresh={onRefresh}
        enabled={!refreshDisabled}
        tintColor={theme.colors.textTertiary}
        colors={[theme.colors.textTertiary]}
        progressBackgroundColor={theme.colors.surfaceElevated}
      >
        {children}
      </RefreshControl>
    ),
    [refreshing, onRefresh, refreshDisabled, theme, children]
  );
});

/* --------------------------------------------------------------- screen -- */

export default function ModelsScreen() {
  const theme = useTheme();
  const router = useRouter();
  // The pinned block is a non-scroll sibling: under iOS native tabs `Screen`
  // pads the column by `top` (0) on purpose, because UIKit credits the top
  // inset to the first *scroll view* — which here is the list below the
  // pinned block, not the block itself. The pinned block therefore owes the
  // difference between the physical top edge and what the column already
  // padded (`edgeTop - top`: the full inset on iOS native tabs, 0 on
  // Android/stack/web where the column padding already clears it). Derived
  // from `Screen`'s own insets hook — never a raw safe-area read here. The
  // list's `contentInsetAdjustmentBehavior="never"` below stops UIKit from
  // padding the list a second time inside its frame.
  const screenInsets = useScreenInsets();
  const pinnedTopPadding = Math.max(0, screenInsets.edgeTop - screenInsets.top);

  // The catalog is the largest read the app makes. Restored from disk at
  // launch when there is a stored copy; otherwise read once this tab is
  // warm, so it does not contend with the Overview's first requests.
  const modelsWarm = useTabWarm(10_000);
  const query = useModels(modelsWarm);
  const online = useIsOnline();
  // `useTabFocused`, not raw `useIsFocused`: the `null` (unknown) state
  // defaults to focused once here at the root, and the same boolean is
  // threaded into every row/logo below so ~50 rows do not each subscribe.
  // Declared before the catalog memo so the blurred-tab gate on sorting
  // (below) can read it: `NativeTabs` mounts this screen at launch whether
  // or not it is the visible tab.
  const isFocused = useTabFocused();
  // Live font scale (shared store): a mid-session Dynamic Type change busts
  // the row memos exactly once via the derived width/`largeType` props,
  // instead of one-shot `PixelRatio.getFontScale()` reads leaving 1x widths
  // under 2x glyphs until an unrelated re-render.
  const fontScale = useDisplayFontScale();
  const scaledFootnoteLineHeight = useScaledLineHeight(theme.type.footnote.lineHeight);
  const models = query.data;

  // Rows whose id the app cannot navigate to are dropped before anything
  // counts, searches, sorts or renders them (#16 list half): an empty,
  // whitespace or empty/dot-segment id would key-collide, fail the detail
  // screen's own guard, and throw in `encodeModelId` if it were ever
  // fetched. The count line below reports this filtered total, so the
  // header never claims models the list cannot show.
  const catalogModels = useMemo(() => usableCatalogModels(models), [models]);

  // One provider-icon map for the whole list (performance#6): hoisted to the
  // screen and handed to every row, so a hundred mounted logos share one
  // query observer and one map build instead of each subscribing — and each
  // rebuilding the same map on the same tick — for themselves.
  // One observer for the map, its success stamp, and the read's error:
  // `useProviderIcons` swallows its error by design (a logo is decoration),
  // so the Retry-After deadline behind a failed icons read surfaces here
  // for the refresh gate below to honour alongside the catalog's. A single
  // subscription also avoids two tab-return refetch registrations racing
  // and cancelling each other.
  const {
    icons,
    dataUpdatedAt: iconsUpdatedAt,
    error: iconsError,
  } = useProviderIconsWithMeta(modelsWarm);

  // Offline-safe pull-to-refresh (the house pattern every sibling screen
  // uses): TanStack pauses an offline refetch (`fetchStatus: 'paused'`,
  // `isFetching` false), so `isRefetching` alone reads false and the
  // RefreshControl dismisses instantly with nothing telling the reader the
  // refresh never happened. The latch stays up until `settleOrPaused`
  // reports the refetches settled *or paused*. The provider-icons query is
  // invalidated alongside the catalog (#16): a transient icons failure
  // (proxy 500, captive portal) left every tile on its initials until the
  // icons query's own schedule happened to re-ask, while the reader was
  // pulling precisely where the broken logos were.
  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);
  const handleRefresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    // In-handler Retry-After gate: disabling the pull/List callers alone
    // leaves the Try again buttons (and the list's own retry paths) live,
    // so the handler itself refuses while the catalog read's server-named
    // wait still runs.
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) return;
    // The icons half of the same wait (#11): `refreshDisabledUntil` counts
    // both reads, so the gate must too — an icons-only cooldown otherwise
    // let a native pull / Try again re-invalidate icons inside its wait.
    if (iconsError && retryAfterRemainingMs(toApiError(iconsError)) > 0) return;
    refreshInFlightRef.current = true;
    setManualRefreshing(true);
    try {
      await settleOrPaused(queryClient, [
        query.refetch(),
        queryClient.invalidateQueries({ queryKey: queryKeys.providerIcons() }),
      ]);
    } finally {
      refreshInFlightRef.current = false;
      setManualRefreshing(false);
    }
  }, [queryClient, query, iconsError]);
  const refreshing = manualRefreshing || query.isRefetching;

  const listRef = useRef<FlatList<Model>>(null);
  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);

  // Return-focus bookkeeping for the detail pop (#8): the id of the row
  // whose tap pushed the detail screen, and every mounted row's host node
  // keyed by id, so regaining focus can land TalkBack/VoiceOver/web focus
  // back on the row just read instead of the top of the catalog. The
  // register callback is one stable two-argument function (never a fresh
  // per-row closure), so it cannot defeat the rows' `memo` below.
  const rowNodesRef = useRef(new Map<string, ComponentRef<typeof Pressable> | null>());
  const lastOpenedIdRef = useRef<string | null>(null);
  const registerRowNode = useCallback((id: string, node: ComponentRef<typeof Pressable> | null) => {
    if (node) rowNodesRef.current.set(id, node);
    else rowNodesRef.current.delete(id);
  }, []);

  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [freeOnly, setFreeOnly] = useState(false);

  // Local control state must not outlive the credential it was typed
  // against. The search field is free text a reader can paste anything
  // into — plausibly an API key typed/searched in the wrong field — and
  // `clearAllLocalData`'s contract covers every *stored* surface but
  // cannot reach React state in a tab `NativeTabs`/`ThemeGate` keep
  // mounted: a wipe (or a disconnect, which bumps the credential epoch)
  // reported success while the pasted secret sat in this field. Reset on
  // both edges so the wipe's promise is true of the screen the reader is
  // looking at, not only of disk and cache.
  const credentialEpoch = useCredentialEpoch();
  const resetLocalControls = useCallback(() => {
    setSearch('');
    setSortKey('name');
    setFreeOnly(false);
    // A reset reorders/refilters the whole list (back to the full,
    // name-sorted catalog), so it owes the same return-to-top as every
    // other reorder path below — keeping the old offset would strand the
    // reader mid-list in a result whose first rows they never saw. The
    // pending return-focus target goes too: its row may not survive the
    // reset, and restoring focus onto a reordered list's stale offset
    // would mislead.
    lastOpenedIdRef.current = null;
    scrollToTop();
  }, [scrollToTop]);
  const previousEpochRef = useRef(credentialEpoch);
  useEffect(() => {
    if (previousEpochRef.current === credentialEpoch) return;
    previousEpochRef.current = credentialEpoch;
    resetLocalControls();
  }, [credentialEpoch, resetLocalControls]);
  useEffect(
    () =>
      subscribeWipeGeneration(() => {
        resetLocalControls();
      }),
    [resetLocalControls]
  );

  // Keeps typing responsive on a 458-item filter; the list re-renders one
  // frame behind the keystroke, which is imperceptible and much cheaper than
  // re-filtering on every character.
  const deferredSearch = useDeferredValue(search);
  // Whitespace-split AND semantics (keys-models#9): every token must match,
  // so "gpt 4o" finds GPT-4o and "free image tools" narrows by capability.
  // Kept as one joined string so the filter memo keys on its value, not on a
  // fresh array identity per render.
  const needle = deferredSearch.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');

  // The per-model haystack index, built lazily on the first non-empty search
  // term (never at launch in this possibly-blurred tab, and never per
  // keystroke) and keyed on the catalog answer plus *whether* a term exists
  // — not its content, so typing never rebuilds it. A plain memo, not the
  // render-phase setState this replaced: building during render made React
  // discard the pass and re-render (on the first keystroke, and again
  // whenever the catalog identity moved under an active search — every
  // refetch is a fresh identity), stalling a frame on a low-end phone, and
  // the state cache retained the superseded catalog until the next build.
  const hasNeedle = needle.length > 0;
  const searchIndex = useMemo<ReadonlyMap<string, string>>(() => {
    if (!hasNeedle) return EMPTY_SEARCH_INDEX;
    const built = new Map<string, string>();
    for (const model of catalogModels) built.set(model.id, searchHaystack(model));
    return built;
  }, [catalogModels, hasNeedle]);

  // Pre-sorted catalog orders, built once per catalog answer — never per
  // keystroke. Each sort order is computed lazily on first selection and
  // cached, so catalog load pays no sorts the user never asked for. The
  // blended-price decoration is likewise lazy *inside* `sortedFor` and
  // only for the price key (unpriced sorts last via Infinity): building it
  // up front charged every catalog change — including a refetch landing
  // while this mounted-but-blurred tab sits behind another one — for a
  // sort nobody had requested. Name collation goes through one
  // module-scope `Intl.Collator` (`compareModels`) instead of a fresh
  // collator per `localeCompare` call.
  const catalog = useMemo(() => {
    const cache = new Map<SortKey, Model[]>();
    let decorated: readonly { model: Model; price: number }[] | null = null;
    const sortedFor = (key: SortKey): Model[] => {
      const hit = cache.get(key);
      if (hit) return hit;
      let sorted: Model[];
      if (key === 'price') {
        // Price sorts on the precomputed decoration (no per-comparison
        // recompute); the tiebreak is the same collator ordering
        // `compareModels` uses.
        decorated ??= catalogModels.map((model) => ({
          model,
          price: blendedPerMillion(model) ?? Number.POSITIVE_INFINITY,
        }));
        sorted = [...decorated]
          .sort((a, b) => {
            if (a.price === b.price) {
              return compareModels(a.model, b.model, 'name');
            }
            return a.price < b.price ? -1 : 1;
          })
          .map((d) => d.model);
      } else {
        sorted = [...catalogModels].sort((a, b) => compareModels(a, b, key));
      }
      cache.set(key, sorted);
      return sorted;
    };
    return { sortedFor };
  }, [catalogModels]);

  // Filtering preserves order, so the visible list is a pure filter over the
  // pre-sorted array — no sort on any keystroke.
  const visible = useMemo(() => {
    // Blurred-tab gate: `NativeTabs` mounts this screen at launch, so
    // asking `sortedFor` for the default name order here would run the
    // ~3,900-compare collation sort during the startup burst for a tab
    // nobody is looking at (and again on every refetch identity change
    // while hidden). While blurred the list simply holds catalog order;
    // the first focused render pays for the requested sort/filter.
    if (!isFocused) return catalogModels;
    // Dedupe + cap: an accidental long paste must not degenerate the filter
    // into thousands of repeated `includes` over every haystack (#12).
    const tokens = needle ? [...new Set(needle.split(' '))].slice(0, 8) : [];
    const sorted = catalog.sortedFor(sortKey);
    if (tokens.length === 0) {
      return freeOnly ? sorted.filter((m) => isFreeVariant(m.id)) : sorted;
    }
    return sorted.filter((model) => {
      if (freeOnly && !isFreeVariant(model.id)) return false;
      const haystack = searchIndex.get(model.id) ?? '';
      return tokens.every((token) => haystack.includes(token));
    });
  }, [catalog, catalogModels, isFocused, needle, searchIndex, sortKey, freeOnly]);

  // Blurred-tab pre-sort (#10): the name collation is the largest synchronous
  // task in the tab switch, so pay it while this tab is hidden and idle
  // (after interactions) instead of inside the first focused render, where
  // it competes with the transition animation. The result lands in the
  // catalog closure's cache, so the focus flip is paint-only when the
  // interaction queue has drained first.
  useEffect(() => {
    if (isFocused || catalogModels.length === 0) return;
    const handle = InteractionManager.runAfterInteractions(() => {
      catalog.sortedFor(sortKey);
    });
    return () => handle.cancel();
  }, [catalog, catalogModels, isFocused, sortKey]);

  // Web roving tabindex for the rows (#2): RNW gives every mounted row
  // tabIndex 0 (~60 stops). Exactly one mounted row — the anchor — carries
  // 0; Arrow/Home/End move DOM focus between mounted neighbours via the
  // row-node registry. Native untouched.
  const [rowAnchorIndex, setRowAnchorIndex] = useState(0);
  const visibleRef = useRef(visible);
  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);
  const focusRowAtIndex = useCallback((index: number) => {
    const list = visibleRef.current;
    if (list.length === 0) return;
    const clamped = Math.max(0, Math.min(index, list.length - 1));
    setRowAnchorIndex(clamped);
    const target = list[clamped];
    if (!target) return;
    const focusNode = () => rowNodesRef.current.get(target.id)?.focus?.();
    if (rowNodesRef.current.has(target.id)) {
      focusNode();
    } else {
      listRef.current?.scrollToIndex({ index: clamped, animated: false });
      setTimeout(focusNode, 80);
    }
  }, []);
  const handleRowKeyDown = useCallback(
    (id: string, e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
      if (e.repeat) return;
      const list = visibleRef.current;
      const current = list.findIndex((m) => m.id === id);
      if (current < 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault?.();
        focusRowAtIndex(current + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault?.();
        focusRowAtIndex(current - 1);
      } else if (e.key === 'Home') {
        e.preventDefault?.();
        focusRowAtIndex(0);
      } else if (e.key === 'End') {
        e.preventDefault?.();
        focusRowAtIndex(list.length - 1);
      }
    },
    [focusRowAtIndex]
  );
  // Keep the anchor inside the mounted/viewable window as the reader
  // scrolls (wheel/trackpad): only move it when it has left the viewable
  // range, so this does not re-render the window per scroll frame.
  const handleViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      if (Platform.OS !== 'web' || viewableItems.length === 0) return;
      const indices = viewableItems
        .map((v) => v.index)
        .filter((i): i is number => typeof i === 'number');
      if (indices.length === 0) return;
      const first = Math.min(...indices);
      const last = Math.max(...indices);
      setRowAnchorIndex((prev) => (prev < first || prev > last ? first : prev));
    },
    []
  );

  // Double-tap guard: on a slow device the first tap's transition can lag
  // enough that a second tap reads as "that missed" and pushes the same
  // detail screen twice. The lock is set synchronously before the push,
  // cleared when this tab regains focus (the user has come back from the
  // detail screen, so a new tap is deliberate again), and failsafes on a
  // timeout in case the push never navigates.
  const openLockRef = useRef(false);
  const openLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!isFocused) return;
    openLockRef.current = false;
    if (openLockTimerRef.current) {
      clearTimeout(openLockTimerRef.current);
      openLockTimerRef.current = null;
    }
    // Return focus to the row that opened the detail screen (#8): without
    // this, popping back drops TalkBack/web focus at the top of the
    // catalog and every inspect-and-return cycle re-swipes from the
    // pinned controls. Consumed exactly once — a later tab switch must
    // not yank focus back to a stale row — and dropped if the row's node
    // is gone (unmounted/recycled while the detail was up).
    const openedId = lastOpenedIdRef.current;
    if (openedId === null) return;
    lastOpenedIdRef.current = null;
    const node = rowNodesRef.current.get(openedId);
    if (!node) return;
    const opened = catalogModels.find((model) => model.id === openedId);
    focusRowNode(node, opened ? modelDisplayName(opened) : openedId);
  }, [catalogModels, isFocused]);
  const openModel = useCallback(
    (id: string) => {
      if (openLockRef.current) return;
      lastOpenedIdRef.current = id;
      openLockRef.current = true;
      if (openLockTimerRef.current) clearTimeout(openLockTimerRef.current);
      openLockTimerRef.current = setTimeout(() => {
        openLockRef.current = false;
        openLockTimerRef.current = null;
      }, 1500);
      router.push({ pathname: '/model/[id]', params: { id } });
    },
    [router]
  );

  // A reordered or refiltered list always lands at its top (keys-models#1):
  // keeping the old offset would strand the reader mid-list in a result whose
  // first rows they never saw. Applied on sort change, on the free-only
  // toggle, on search clear/submit, and when the *settled* (deferred) search
  // term changes (below) — deliberately not per raw keystroke, which would
  // fight the reader's own typing position.
  const handleSortChange = useCallback(
    (key: SortKey) => {
      setSortKey(key);
      scrollToTop();
    },
    [scrollToTop]
  );

  const handleFreeOnlyChange = useCallback(
    (next: boolean) => {
      setFreeOnly(next);
      scrollToTop();
    },
    [scrollToTop]
  );

  const searchInputRef = useRef<TextInput>(null);
  const focusSearchInput = useCallback(() => {
    searchInputRef.current?.focus();
    if (Platform.OS === 'ios') {
      const node = searchInputRef.current ? findNodeHandle(searchInputRef.current) : null;
      if ((node ?? searchInputRef.current) != null)
        AccessibilityInfo.setAccessibilityFocus((node ?? searchInputRef.current) as never);
    }
  }, []);
  const clearSearch = useCallback(() => {
    setSearch('');
    scrollToTop();
    focusSearchInput();
  }, [scrollToTop, focusSearchInput]);

  const clearFilters = useCallback(() => {
    setSearch('');
    setFreeOnly(false);
    scrollToTop();
    focusSearchInput();
  }, [scrollToTop, focusSearchInput]);

  // `focused`/`online` are deliberately NOT threaded here (#0): they are
  // consumed only by each logo leaf's image gate, and as row props they
  // defeated every row memo on each flip. Omitting both at the VendorLogo
  // call routes to its signalling wrapper, so a flip re-renders logo leaves
  // only. The web anchor is clamped here so a shrunken result keeps exactly
  // one tabbable row.
  const effectiveAnchorIndex = Math.max(
    0,
    Math.min(rowAnchorIndex, Math.max(0, visible.length - 1))
  );
  const renderItem = useCallback(
    ({ item, index }: { item: Model; index: number }) => (
      <ModelRow
        model={item}
        icons={icons}
        iconsUpdatedAt={iconsUpdatedAt}
        fontScale={fontScale}
        webTabbable={Platform.OS === 'web' && index === effectiveAnchorIndex}
        onRowKeyDown={handleRowKeyDown}
        onPress={openModel}
        rowRef={registerRowNode}
      />
    ),
    [
      icons,
      iconsUpdatedAt,
      fontScale,
      effectiveAnchorIndex,
      handleRowKeyDown,
      openModel,
      registerRowNode,
    ]
  );

  const totalCount = catalogModels.length;
  // The raw answer, before unusable-id rows drop out: the empty states
  // below branch on it because "the route returned nothing", "the route
  // returned rows this app cannot use" and "a filter matched nothing" are
  // three different causes with three different remedies.
  const rawCount = models?.length ?? 0;
  const priceColumnWidth = priceColumnWidthForFontScale(fontScale);
  const modelNoun = totalCount === 1 ? 'model' : 'models';
  const filtering = needle.length > 0 || freeOnly;
  /**
   * The header's count line, or `null` while no read has answered.
   *
   * A failed *first* read leaves `models` undefined too, and the header used to
   * divide by it anyway: "0 models in the catalog" printed directly above the
   * error state — a claim about the catalog made by a request that never came
   * back. Zero is a real answer here (the route returns the whole catalog in one
   * response), so it stays reachable only from data — and `null`, not a flag, so
   * the template literal cannot render a count it does not have. The empty state
   * branches on the same `null`, so the two cannot disagree about whether
   * anything was read.
   */
  const countLine =
    models === undefined
      ? null
      : filtering && totalCount > 0
        ? `${formatInteger(visible.length)} of ${formatInteger(totalCount)} ${modelNoun} ${
            visible.length === 1 ? 'matches' : 'match'
          }`
        : totalCount === 0 && rawCount > 0
          ? '0 usable models in the catalog'
          : `${formatInteger(totalCount)} ${modelNoun} in the catalog`;

  // The title's caption is the count line alone. The age used to be folded
  // into this static string (`formatLastUpdated` at render time), which froze
  // at "Updated just now" for the whole session while the tab sat idle — the
  // `FreshnessNote` in the pinned block owns its own tick, so the age
  // escalates without re-rendering this screen.
  const titleCaption =
    countLine === null
      ? query.isError
        ? 'The catalog did not load'
        : query.data === undefined && (!online || query.fetchStatus === 'paused')
          ? 'Offline — the catalog has not loaded'
          : 'Loading the public catalog'
      : countLine;

  // Announce the settled result count (a11y-platform#9): the visible count
  // line updates silently while typing, and `accessibilityLiveRegion` never
  // speaks on iOS — so after a typing pause the count is announced outright.
  // Only while a filter/search is actually applied (the full-catalog count on
  // load is not news), only once per distinct count, and re-armed when the
  // filter clears so searching the same term again announces again.
  const lastAnnounced = useRef<string | null>(null);
  useEffect(() => {
    if (!filtering || countLine === null) {
      lastAnnounced.current = null;
      return;
    }
    // While blurred `visible` holds raw catalog order (the sort/filter
    // gate above), so its count would announce a result the reader never
    // saw; the refocus render re-runs this with the real count.
    if (!isFocused) return;
    if (lastAnnounced.current === countLine) return;
    const timer = setTimeout(() => {
      lastAnnounced.current = countLine;
      announce(countLine);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [countLine, filtering, isFocused]);

  // Searching while scrolled deep must not strand the viewport at the bottom
  // of the shrunken result list (the search is pinned, so typing is possible
  // at any offset). Keyed on the *settled* deferred term, not the raw
  // keystroke state: when `needle` actually changes, the first matches are
  // the whole point of the search, so the list returns to its top. Mount
  // (needle still at its initial value) does not scroll.
  const previousNeedleRef = useRef(needle);
  useEffect(() => {
    if (needle === previousNeedleRef.current) return;
    previousNeedleRef.current = needle;
    scrollToTop();
  }, [needle, scrollToTop]);

  // The two "the catalog itself is the problem" empties, named once: the
  // route answered with no rows at all (`rawCount === 0` — its answer, not a
  // filter, whatever the search field holds), or it answered with rows every
  // one of which this app must drop as unusable (`rawCount > 0`, usable 0 —
  // the persisted pre-schema path). Neither may borrow the no-match copy or
  // its Clear-search remedy: there is nothing to clear a filter *to*.
  const catalogEmptyState = useMemo(
    () => (
      <EmptyState
        compact
        title="The catalog came back empty"
        body="OpenRouter returned no models. That is the server's answer, not a filter — tap Try again or pull to refresh to ask again."
        action={
          <Button
            label="Try again"
            variant="secondary"
            onPress={() => void handleRefresh()}
            loading={manualRefreshing || query.isFetching}
            disabled={query.fetchStatus === 'paused'}
          />
        }
      />
    ),
    [handleRefresh, manualRefreshing, query.isFetching, query.fetchStatus]
  );
  const unusableCatalogState = useMemo(
    () => (
      <EmptyState
        compact
        title="No usable models in the catalog"
        body={`OpenRouter returned ${formatInteger(rawCount)} ${
          rawCount === 1 ? 'model' : 'models'
        }, but the app could not use ${rawCount === 1 ? 'it' : 'them'} — every entry had an id the app cannot open. Tap Try again or pull to refresh to ask again.`}
        action={
          <Button
            label="Try again"
            variant="secondary"
            onPress={() => void handleRefresh()}
            loading={manualRefreshing || query.isFetching}
            disabled={query.fetchStatus === 'paused'}
          />
        }
      />
    ),
    [handleRefresh, rawCount, manualRefreshing, query.isFetching, query.fetchStatus]
  );

  // The later of the two reads this screen's refresh re-asks (catalog +
  // provider icons, both invalidated by `handleRefresh`) Retry-After
  // deadlines, so the pull control disables until the last wait retires
  // itself; `undefined` when neither read named a wait.
  const refreshDisabledUntil =
    Math.max(
      query.error ? (toApiError(query.error).retryAfterUntil ?? 0) : 0,
      iconsError ? (toApiError(iconsError).retryAfterUntil ?? 0) : 0
    ) || undefined;

  // Self-retiring wake at the deadline (#11): nothing else re-renders this
  // screen when the wait expires, so the native pull would stay disabled
  // (or the web pill stale) until an unrelated render. Mirrors Screen's own
  // wake pattern.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (refreshDisabledUntil === undefined) return;
    const remaining = refreshDisabledUntil - Date.now();
    const timer = setTimeout(() => setNowTick(Date.now()), Math.max(remaining, 0));
    return () => clearTimeout(timer);
  }, [refreshDisabledUntil]);
  const refreshCoolingDown = refreshDisabledUntil !== undefined && nowTick < refreshDisabledUntil;

  // Memoized FlatList chrome (#9): header/footer/empty/refresh identities
  // must not churn per keystroke — VirtualizedList reconciles those cells
  // whenever identity changes, competing with the keystroke frame.
  const showColumnHeader = countLine !== null;
  const listHeader = useMemo(
    () => (
      <View style={styles.header}>
        <Text variant="caption" tone="tertiary">
          The catalog is public — it works with no API key connected. Prices are the published list
          rates, before provider routing.
        </Text>
        {showColumnHeader ? (
          <View
            testID="models-column-header"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            {...(Platform.OS === 'web'
              ? ({ 'aria-hidden': true } as Record<string, unknown>)
              : null)}
            style={styles.columnHeader}
          >
            <Text variant="overline" tone="tertiary" style={styles.columnHeaderModel}>
              Model
            </Text>
            <View style={[styles.columnHeaderPrice, { width: priceColumnWidth }]}>
              <Text variant="overline" tone="tertiary" tabular>
                In · per 1M
              </Text>
              <Text variant="overline" tone="tertiary" tabular>
                Out
              </Text>
            </View>
          </View>
        ) : null}
      </View>
    ),
    [showColumnHeader, priceColumnWidth]
  );
  const listFooter = useMemo(
    () =>
      visible.length > 0 ? (
        <Text variant="caption" tone="tertiary" style={styles.footer}>
          {visible.length === totalCount
            ? `End of the catalog · ${formatInteger(totalCount)} ${modelNoun}`
            : `End of results · ${formatInteger(visible.length)} of ${formatInteger(totalCount)}`}
        </Text>
      ) : null,
    [visible.length, totalCount, modelNoun]
  );
  // The native control is the `ModelsRefreshControl` descendant above: it
  // reads `Screen`'s deadline-retired refresh-disabled state (published
  // only inside `Screen`, where this component cannot read it) and carries
  // the `textTertiary` spinner tints. This memo keeps the element identity
  // stable across keystrokes (#9); the local `refreshCoolingDown` remains
  // for the in-flow remedy button below, which is not a `Screen`
  // descendant's control to gate.
  const refreshControl = useMemo(
    () => <ModelsRefreshControl refreshing={refreshing} onRefresh={handleRefresh} />,
    [refreshing, handleRefresh]
  );
  const listEmpty = useMemo(() => {
    if (countLine === null) {
      if (
        query.data === undefined &&
        isOfflinePending(query.isPending, query.fetchStatus, online)
      ) {
        return (
          <ErrorState
            compact
            error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
            onRetry={() => void handleRefresh()}
            busy={query.isFetching || manualRefreshing}
            paused={query.fetchStatus === 'paused'}
          />
        );
      }
      if (query.isError && query.error) {
        const apiError = toApiError(query.error);
        return (
          <ErrorState
            compact
            error={query.error}
            onRetry={() => void handleRefresh()}
            // Non-retryable kinds (parse/bad_request/not_found) render no
            // ErrorState button of their own (#14) — a first-load failure
            // must still offer an in-flow remedy, mirroring the detail
            // screen's 404 surface.
            remedyAction={
              apiError.retryable ? undefined : (
                <Button
                  label="Try again"
                  variant="secondary"
                  onPress={() => void handleRefresh()}
                  loading={query.isFetching || manualRefreshing}
                  disabled={refreshCoolingDown || query.fetchStatus === 'paused'}
                />
              )
            }
            busy={query.isFetching || manualRefreshing}
            paused={query.fetchStatus === 'paused'}
          />
        );
      }
      return <CatalogSkeletonList />;
    }
    if (rawCount === 0) return catalogEmptyState;
    if (totalCount === 0) return unusableCatalogState;
    if (filtering) {
      const echo = truncatedSearchEcho(deferredSearch);
      return (
        <EmptyState
          compact
          title={
            needle.length > 0 && freeOnly
              ? `No free models match “${echo}”`
              : needle.length > 0
                ? `No models match “${echo}”`
                : 'No free models in the catalog'
          }
          body={
            needle.length > 0 && freeOnly
              ? 'Search checks the name, id, vendor, modalities and supported parameters. Turning Free only off or clearing search shows matches again.'
              : needle.length > 0
                ? 'Search checks the name, id, vendor, modalities and supported parameters — try fewer words, or a capability like “image” or “tools”.'
                : 'No model in the catalog carries a “:free” variant right now. Turning the filter off shows the full catalog again.'
          }
          action={
            <Button
              label="Clear search and filters"
              variant="secondary"
              onPress={() => {
                clearFilters();
                void haptics.selection();
              }}
            />
          }
        />
      );
    }
    return catalogEmptyState;
    // `query`/`catalogEmptyState` etc. are read whole; keying on the stable
    // primitives they project keeps identity churn off the keystroke path.
  }, [
    countLine,
    rawCount,
    totalCount,
    filtering,
    needle,
    deferredSearch,
    freeOnly,
    online,
    query.data,
    query.isPending,
    query.fetchStatus,
    query.isError,
    query.error,
    query.isFetching,
    manualRefreshing,
    refreshCoolingDown,
    catalogEmptyState,
    unusableCatalogState,
    handleRefresh,
    clearFilters,
  ]);

  return (
    <Screen
      scroll={false}
      testID="models-screen"
      onRefresh={() => void handleRefresh()}
      refreshing={refreshing}
      refreshDisabledUntil={refreshDisabledUntil}
      refreshTitle={query.dataUpdatedAt > 0 ? formatLastUpdated(query.dataUpdatedAt) : undefined}
    >
      {/* Pinned title + search + sort: the heading leads so it is the first
          stop in visual and VoiceOver order on every state, and the two
          controls that refine the catalog stay reachable no matter how far
          the reader has scrolled (keys-models#1). Only this block is pinned
          — the explainer and column header below still scroll with the
          list, so the pinned chrome costs the viewport a few rows, not a
          quarter of a small phone. The freshness line rides here, under the
          title, ticking on its own clock (see `titleCaption`). */}
      <View
        testID="models-pinned-controls"
        style={[
          styles.pinned,
          {
            borderBottomWidth: theme.hairline,
            borderBottomColor: theme.colors.border,
            paddingTop: pinnedTopPadding + theme.spacing.sm,
          },
        ]}
      >
        <ScreenTitle title="Models" caption={titleCaption} />
        {query.dataUpdatedAt > 0 ? (
          <FreshnessNote
            timestamp={query.dataUpdatedAt || null}
            suffix=""
            error={query.data !== undefined && query.isError ? toApiError(query.error) : null}
          />
        ) : (
          // Reserve the box `FreshnessNote` actually renders: its footnote
          // line (18dp) on native, but a real 44dp min-height box on web,
          // where hitSlop cannot grow the hit area. Reserving the native
          // height on web grew the pinned block ~26dp on every cold load
          // when the note swapped in.
          <View
            testID="models-freshness-placeholder"
            style={{
              minHeight: Platform.OS === 'web' ? 44 : scaledFootnoteLineHeight,
            }}
          />
        )}
        <TextField
          variant="search"
          accessibilityLabel="Search models by name, id, vendor, modality or supported parameter"
          value={search}
          onChangeText={setSearch}
          onClear={clearSearch}
          clearAccessibilityLabel="Clear search"
          onSubmitEditing={scrollToTop}
          inputRef={searchInputRef}
          placeholder="Search models"
          maxLength={256}
          returnKeyType="search"
          testID="models-search"
        />
        <View style={styles.controlsRow}>
          <SortControl value={sortKey} onChange={handleSortChange} />
          <FreeOnlyPill active={freeOnly} onChange={handleFreeOnlyChange} />
        </View>
      </View>

      <FlatList
        ref={listRef}
        testID="models-list"
        // The list is not the first scroll descendant credited with the iOS
        // top inset — the pinned block above it is what must clear the
        // status bar (see `Screen`'s chrome contract) — so UIKit must not
        // also pad this list's content, which would leave a dead band
        // under the pinned controls.
        contentInsetAdjustmentBehavior="never"
        data={visible}
        keyExtractor={modelKeyExtractor}
        renderItem={renderItem}
        ItemSeparatorComponent={ModelSeparator}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={5}
        removeClippedSubviews
        contentContainerStyle={styles.listContent}
        refreshControl={refreshControl}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        ListFooterComponent={listFooter}
        onViewableItemsChanged={handleViewableItemsChanged}
        viewabilityConfig={{ itemVisiblePercentThreshold: 50 }}
        onScrollToIndexFailed={(info) => {
          listRef.current?.scrollToOffset({ offset: info.index * 64, animated: false });
        }}
      />
    </Screen>
  );
}

/* ------------------------------------------------------------- skeleton -- */

/**
 * The catalog-shaped loading rows (#4 models half).
 *
 * The generic `SkeletonList` rows are `ListRow`-shaped — a 36pt leading slot
 * and one short value block — which is not this list: a real row is a 36dp
 * vendor tile (`LOGO_SIZE`), a two-line name/subtitle column, and a wide
 * fixed price column carrying the stacked In/Out pair. These rows mirror
 * `ModelRow` box for box (same 56dp floor, same `md` vertical padding, same
 * `lg` gutter, same price-column width, text at the real line heights), so
 * the loaded catalog replaces them without shifting the list — and the
 * column header stays hidden until `countLine` exists to label real rows,
 * rather than floating over skeleton space. One `SkeletonPulse` owns the
 * single loading animation for the group, as bare `Skeleton`s require.
 */
function CatalogSkeletonList() {
  const theme = useTheme();
  const skeletonFontScale = useDisplayFontScale();
  const skeletonPriceWidth = priceColumnWidthForFontScale(skeletonFontScale);
  // Scaled heights (#13): real text line boxes rescale with fontScale but a
  // dp height never does, so raw token heights made each skeleton row
  // shorter than the real row replacing it at large Dynamic Type.
  const bodyLineHeight = useScaledLineHeight(theme.type.body.lineHeight);
  const captionLineHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  const calloutLineHeight = useScaledLineHeight(theme.type.callout.lineHeight);
  return (
    <SkeletonPulse accessibilityLabel="Loading the public catalog">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <View key={i} style={styles.skeletonRow}>
          <Skeleton width={LOGO_SIZE} height={LOGO_SIZE} radius={theme.radius.sm} />
          <View style={{ flex: 1, gap: Spacing.xs }}>
            <Skeleton width="70%" height={bodyLineHeight} />
            <Skeleton width="45%" height={captionLineHeight} />
          </View>
          <View style={[styles.skeletonPrice, { width: skeletonPriceWidth }]}>
            <Skeleton width="100%" height={calloutLineHeight} />
            <Skeleton width="70%" height={calloutLineHeight} />
          </View>
        </View>
      ))}
    </SkeletonPulse>
  );
}

/* ------------------------------------------------------------------ row -- */

/**
 * The pricing fields an override entry can reprice. Condition fields
 * (`min_prompt_tokens`, `utc_start`/`utc_end`, `utc_days`) name *when* an
 * override applies, never *what* it charges, so they never qualify a
 * "free" claim on their own — only a finite, non-negative number under one
 * of these keys does.
 */
const OVERRIDE_PRICE_KEYS: readonly string[] = [
  'prompt',
  'completion',
  'request',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_audio_cache',
  'internal_reasoning',
  'image',
  'image_output',
  'audio',
  'audio_output',
  'web_search',
];

/**
 * One catalog row. Hand-built rather than `ListRow` for one reason: the price
 * column. `ListRow`'s value column is content-sized, so every row's figures
 * started at a different x and long prices squeezed the name — the primary
 * identifier — down to "Amazon: Nova Lit…". Here the name is the flex child
 * (two lines, never shrunk) and the price sits in a fixed-width,
 * right-aligned, tabular column, so the figures align down the list and the
 * name wraps instead of truncating. The accessibility label is composed the
 * same way `ListRow` composes it — one sentence naming the row.
 *
 * Memoized: a settled filter/sort change shifts window indices, which
 * re-renders every shifted cell — but every prop here is identity-stable
 * across keystrokes (model objects survive filtering, the icon map and
 * callbacks are referentially stable until the inputs actually change),
 * so `memo` bails out instead of re-running the surcharge scan, the price
 * formats and a full `VendorLogo` render per shifted row.
 */
const ModelRow = memo(function ModelRow({
  model,
  icons,
  iconsUpdatedAt,
  fontScale,
  webTabbable,
  onRowKeyDown,
  onPress,
  rowRef,
}: {
  model: Model;
  icons: ProviderIconMap;
  /** The provider-icons read's `dataUpdatedAt`, forwarded as the logo's `retryKey`. */
  iconsUpdatedAt: number;
  /**
   * Live display font scale from the screen root's shared subscription.
   * Deliberately NOT the focus/online pair (#0): those are consumed only by
   * the logo leaf, which now subscribes itself via VendorLogo's signalling
   * wrapper, so a flip no longer busts every row memo.
   */
  fontScale: number;
  /** Web only: this row is the roving-tabindex anchor (#2). */
  webTabbable: boolean;
  /** Web Arrow/Home/End navigation, screen-owned and stable. */
  onRowKeyDown: (
    id: string,
    e: { key: string; preventDefault?: () => void; repeat?: boolean }
  ) => void;
  onPress: (id: string) => void;
  /** Stable screen-owned registry for the row's host node, keyed by model id (#8 return-focus). */
  rowRef: (id: string, node: ComponentRef<typeof Pressable> | null) => void;
}) {
  const theme = useTheme();
  const displayName = modelDisplayName(model);
  const vendor = vendorOf(model.id);
  const input = pricePerMillion(model.pricing?.prompt);
  const output = pricePerMillion(model.pricing?.completion);
  const blended = blendedPerMillion(model);
  const unknownPrice = input === null && output === null;
  const incomplete = !unknownPrice && (input === null || output === null);
  const freePerToken = blended === 0;
  const pricingRecord = (model.pricing ?? {}) as unknown as Record<string, unknown>;
  const hasSurcharge = Object.entries(pricingRecord).some(
    ([key, v]) => key !== 'prompt' && key !== 'completion' && typeof v === 'number' && v > 0
  );
  // A priced override reprices matching requests above the (zero) base
  // rate, so "Free" needs the same qualifier the detail screen gives it:
  // any override entry carrying a real price under a price key. Condition
  // fields and negative sentinels (-1 = not priced) never qualify.
  const overrideEntries = Array.isArray(pricingRecord.overrides) ? pricingRecord.overrides : [];
  const hasPricedOverride = overrideEntries.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      OVERRIDE_PRICE_KEYS.some((key) => {
        const value = (entry as Record<string, unknown>)[key];
        return typeof value === 'number' && Number.isFinite(value) && value >= 0;
      })
  );
  const context = formatContextLength(model.context_length);
  // No free marker in the subtitle any more: the price column carries the
  // single word "Free" (below), and a green $0.00 In/Out pair here read as a
  // measured winner/savings signal no other free surface makes. The
  // surcharge/override qualifiers move to the spoken label (and an
  // "at base rate"/"per token" caption under the visual "Free").
  const subtitle = [vendor, context === 'context unknown' ? null : context]
    .filter(Boolean)
    .join(' · ');
  // Spoken price, spelled out separately from the visual pair.
  const spokenPrice = unknownPrice
    ? 'price not published'
    : incomplete
      ? input === null
        ? `input not priced, output ${formatPricePer1M(output)} per 1M tokens`
        : `input ${formatPricePer1M(input)}, output not priced, per 1M tokens`
      : freePerToken
        ? hasPricedOverride && hasSurcharge
          ? 'free per token at base rate'
          : hasPricedOverride
            ? 'free at base rate'
            : hasSurcharge
              ? 'free per token'
              : 'free'
        : `input ${formatPricePer1M(input)}, output ${formatPricePer1M(output)}, per 1M tokens`;
  // Large Dynamic Type: the price column scales with the font and the name
  // is uncapped, so identifiers and figures survive 1.3x–2x by growing the
  // row instead of truncating inside a flat 92dp box.
  const largeType = fontScale >= 1.3;
  const rowPriceColumnWidth = priceColumnWidthForFontScale(fontScale);
  // Reserve the paid pair's height (#6): single-line Free/Not-priced states
  // centered in a variable-height column floated ~12dp below the In line.
  // Two scaled callout lines + the column gap tracks Dynamic Type.
  const scaledCalloutLineHeight = useScaledLineHeight(theme.type.callout.lineHeight);
  const priceColumnMinHeight = scaledCalloutLineHeight * 2 + Spacing.xxs;
  return (
    <Pressable
      ref={(node) => rowRef(model.id, node)}
      onPress={() => {
        void haptics.selection();
        onPress(model.id);
      }}
      accessibilityRole="button"
      accessibilityLabel={[displayName, subtitle, spokenPrice].filter(Boolean).join(', ')}
      {...(Platform.OS === 'web'
        ? ({
            tabIndex: webTabbable ? 0 : -1,
            onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) =>
              onRowKeyDown(model.id, e),
          } as Record<string, unknown>)
        : null)}
      accessibilityHint="Opens pricing, capabilities and providers for this model"
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
      ]}
    >
      <View style={styles.row}>
        <View style={styles.logoOffset}>
          <VendorLogo
            vendor={vendor}
            size={LOGO_SIZE}
            icons={icons}
            transitionMs={0}
            retryKey={iconsUpdatedAt}
          />
        </View>
        <View style={styles.rowMain}>
          <Text variant="body" numberOfLines={largeType ? undefined : 2}>
            {displayName}
          </Text>
          <Text
            variant="caption"
            tone="tertiary"
            numberOfLines={largeType ? undefined : 2}
            style={{ marginTop: theme.spacing.xxs }}
          >
            {subtitle}
          </Text>
        </View>
        <View
          style={[
            styles.priceColumn,
            { width: rowPriceColumnWidth, minHeight: priceColumnMinHeight },
          ]}
          testID="model-price-column"
        >
          {unknownPrice ? (
            <Text variant="callout" tone="tertiary" tabular>
              Not priced
            </Text>
          ) : incomplete ? (
            // The known side's published figure stays visible as the
            // callout line, the missing side as a muted one-line caption
            // (`In —`/`Out —`), so the row keeps the paid rows' two-line
            // height — the spelled-out "input/output not priced" measured
            // wider than the fixed price column and wrapped, spiking
            // these rows ~16dp taller than their neighbours. The full
            // sentence still reaches AT in the spoken label above.
            <>
              <Text variant="callout" tone="tertiary" tabular>
                {input === null
                  ? `Out ${formatPricePer1M(output)}`
                  : `In ${formatPricePer1M(input)}`}
              </Text>
              <Text variant="caption" tone="tertiary" tabular>
                {input === null ? 'In —' : 'Out —'}
              </Text>
            </>
          ) : freePerToken ? (
            <>
              <Text variant="callout" tone="success" tabular>
                Free
              </Text>
              {hasPricedOverride && hasSurcharge ? (
                <>
                  <Text variant="caption" tone="tertiary" tabular>
                    per token
                  </Text>
                  <Text variant="caption" tone="tertiary" tabular>
                    at base rate
                  </Text>
                </>
              ) : hasPricedOverride ? (
                <Text variant="caption" tone="tertiary" tabular>
                  at base rate
                </Text>
              ) : hasSurcharge ? (
                <Text variant="caption" tone="tertiary" tabular>
                  per token
                </Text>
              ) : null}
            </>
          ) : (
            <>
              <Text variant="callout" tone="primary" tabular>
                {`In ${formatPricePer1M(input)}`}
              </Text>
              <Text variant="callout" tone="primary" tabular>
                {`Out ${formatPricePer1M(output)}`}
              </Text>
            </>
          )}
        </View>
        {/* Static-SVG disclosure glyph (#4): the same 16dp RowChevron every
            other navigable list uses — no per-row SymbolView font-load. */}
        <RowChevron size={16} tone="tertiary" />
      </View>
    </Pressable>
  );
});

/**
 * The hairline between rows: a plain inset rule, inset to the text column so
 * it starts under the name rather than under the vendor tile (visual#44) —
 * rows are a list, not a stack of cards.
 */
function ModelSeparator() {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.separator,
        { height: theme.hairline, backgroundColor: theme.colors.separator },
      ]}
    />
  );
}

/* ------------------------------------------------------- sort controls -- */

/**
 * The shared pill surface for the sort radios and the free-only toggle —
 * the `Segmented` treatment, because the hairline it replaced was invisible
 * in sunlight: every pill reserves the same 1.5pt border (accent when
 * selected, `borderStrong` when not, so selection never shifts layout and
 * an unselected pill has a boundary on the page ground), the selected fill
 * is `selectedSubtle`, and pressed/hovered take the `surfacePressed` wash
 * `Button`/`ListRow`/`Chip` use instead of a blanket opacity dim.
 */
function pillStyle(
  theme: Theme,
  selected: boolean,
  pressed: boolean,
  hovered?: boolean,
  focused?: boolean
) {
  return [
    styles.sortPill,
    {
      borderRadius: theme.radius.pill,
      borderWidth: 1.5,
      borderColor: selected ? theme.colors.accent : theme.colors.borderStrong,
      backgroundColor: selected ? theme.colors.selectedSubtle : theme.colors.surfaceSunken,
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
  ];
}

/**
 * Four options with two-word labels do not fit a `Segmented`, and a full-screen
 * picker is far too much ceremony for a list that is otherwise one tap deep.
 * A wrapping row of pills (inside the screen's controls row, Free-only
 * trailing in the same flow) is the compact control that fits at phone
 * widths: the old horizontal scroll viewport beside the pinned Free-only
 * pill left ~233dp for ~280dp of pills at 360dp, clipping Newest to a sliver
 * with the scroll indicator hidden — wrapping keeps every option fully
 * readable at any Dynamic Type size, at the cost of an occasional second
 * pinned row.
 *
 * Web keyboard support migrates `Segmented`'s idiom: one roving tab stop
 * (the selected radio), `aria-checked`, and Arrow/Home/End/Space handling
 * with focus moved to the newly selected pill (Space scrolls the page
 * unless prevented, and RNW drops `accessibilityState`, so without this a
 * web keyboard/screen-reader user tabbed through four unselected radios).
 */
function SortControl({ value, onChange }: { value: SortKey; onChange: (key: SortKey) => void }) {
  const theme = useTheme();
  const selectedIndex = SORT_OPTIONS.findIndex((option) => option.key === value);
  const pillRefs = useRef<({ focus?: () => void } | null)[]>([]);

  const selectAt = useCallback(
    (index: number) => {
      const option = SORT_OPTIONS[index];
      if (!option) return;
      void haptics.selection();
      onChange(option.key);
      if (Platform.OS === 'web') pillRefs.current[index]?.focus?.();
    },
    [onChange]
  );
  const selectStep = useCallback(
    (from: number, direction: 1 | -1) => {
      const count = SORT_OPTIONS.length;
      selectAt((((from + direction) % count) + count) % count);
    },
    [selectAt]
  );

  return (
    <View style={styles.sortRow} accessibilityRole="radiogroup" accessibilityLabel="Sort models">
      {SORT_OPTIONS.map((option, i) => {
        const selected = option.key === value;
        return (
          <Pressable
            key={option.key}
            ref={(r) => {
              pillRefs.current[i] = r;
            }}
            onPress={() => {
              void haptics.selection();
              onChange(option.key);
            }}
            accessibilityRole="radio"
            {...(Platform.OS === 'web'
              ? ({
                  tabIndex: i === selectedIndex ? 0 : -1,
                  'aria-checked': selected,
                  onKeyDown: (e: {
                    key: string;
                    preventDefault?: () => void;
                    repeat?: boolean;
                  }) => {
                    if (e.repeat) return;
                    if (e.key === ' ') {
                      e.preventDefault?.();
                      void haptics.selection();
                      onChange(option.key);
                    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                      e.preventDefault?.();
                      selectStep(i, 1);
                    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                      e.preventDefault?.();
                      selectStep(i, -1);
                    } else if (e.key === 'Home') {
                      e.preventDefault?.();
                      selectAt(0);
                    } else if (e.key === 'End') {
                      e.preventDefault?.();
                      selectAt(SORT_OPTIONS.length - 1);
                    }
                  },
                } as Record<string, unknown>)
              : null)}
            accessibilityState={{ selected, checked: selected }}
            // The label is the option's *name* and the hint is its explanation.
            // Swapping them made all four pills announce as "the option's hint",
            // so a screen-reader user could not tell which sort was selected.
            accessibilityLabel={option.label}
            accessibilityHint={option.hint}
            style={({
              pressed,
              hovered,
              focused,
            }: {
              pressed: boolean;
              hovered?: boolean;
              focused?: boolean;
            }) => pillStyle(theme, selected, pressed, hovered, focused)}
          >
            <Text
              variant="caption"
              tone={selected ? 'accent' : 'secondary'}
              style={selected ? styles.sortPillSelected : undefined}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * The free-only filter pill (keys-models#9): a toggle beside the sort radios,
 * sharing their pill language, narrowing the catalog to `:free` variants —
 * the free-variant models a free-tier reader is actually choosing between
 * (the filter is the suffix alone; a `:free` model's row still shows its
 * published price, or "Not priced", exactly as published).
 * A checkbox, not a fifth radio: it combines with any sort and any search
 * instead of replacing them.
 */
function FreeOnlyPill({
  active,
  onChange,
}: {
  active: boolean;
  onChange: (next: boolean) => void;
}) {
  const theme = useTheme();

  return (
    <Pressable
      onPress={() => {
        void haptics.selection();
        onChange(!active);
      }}
      accessibilityRole="checkbox"
      {...(Platform.OS === 'web'
        ? ({
            tabIndex: 0,
            'aria-checked': active,
            onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
              if (e.key === ' ' && !e.repeat) {
                e.preventDefault?.();
                void haptics.selection();
                onChange(!active);
              }
            },
          } as Record<string, unknown>)
        : null)}
      accessibilityState={{ checked: active }}
      accessibilityLabel="Free only"
      accessibilityHint="Show only free-variant models (:free)"
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => pillStyle(theme, active, pressed, hovered, focused)}
    >
      <Text
        variant="caption"
        tone={active ? 'accent' : 'secondary'}
        style={active ? styles.sortPillSelected : undefined}
      >
        Free only
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // The list sits outside `Screen`'s scroll container, so it carries the
  // gutter itself — from the same tokens, not a literal copy of them. The
  // 640 cap mirrors `Screen`'s scroll-content cap (and the workspaces list):
  // pixel-identical at phone widths, centred and readable on tablet/web,
  // where `scroll={false}` would otherwise stretch the rows edge to edge.
  listContent: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingBottom: Spacing.huge,
  },
  pinned: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.md,
    gap: Spacing.md,
  },
  controlsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, alignItems: 'center' },
  header: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.md,
    gap: Spacing.md,
  },
  columnHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  // The header's two-line price label is right-aligned to the same right
  // edge as the rows' price column (both sit inside the same `lg` gutter),
  // so no fixed width is needed here — the label sizes to its longest line
  // and its right edge coincides with the column's.
  columnHeaderPrice: {
    alignItems: 'flex-end',
    flexShrink: 0,
  },
  // The header row already carries the `lg` gutter, so the offset to the
  // name column is just the tile plus the row gap — `TEXT_COLUMN_INSET`
  // includes the gutter and would overshoot by it here.
  columnHeaderModel: { marginStart: LOGO_SIZE + Spacing.md },
  // Box-for-box with `row` below (56dp floor, `md` vertical padding, `lg`
  // gutter, `md` gap), so a skeleton row and the real row occupying its
  // place have the same height and the list does not jump on data.
  skeletonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 56,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    gap: Spacing.md,
  },
  // The stacked In/Out pair's placeholder: the real fixed price-column
  // width, right-aligned like the figures it stands in for.
  skeletonPrice: {
    width: PRICE_COLUMN_WIDTH,
    alignItems: 'flex-end',
    flexShrink: 0,
    gap: Spacing.xxs,
  },
  sortRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, flexGrow: 1, flexShrink: 1 },
  sortPill: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.md },
  sortPillSelected: { fontWeight: '700' },
  footer: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.sm,
    textAlign: 'center',
  },
  row: {
    flexDirection: 'row',
    // flex-start (#6): the price column reserves its two-line height, so
    // the first figure's baseline is row-invariant; the logo takes the
    // optical top offset below instead of centering against the tallest
    // sibling (ProviderCard precedent).
    alignItems: 'flex-start',
    // A floor, never a frame (mirrors `ListRow`): at large Dynamic Type the
    // two-line name/subtitle grow the row instead of clipping inside it.
    minHeight: 56,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    gap: Spacing.md,
  },
  rowMain: { flex: 1, minWidth: 0 },
  logoOffset: { marginTop: Spacing.xxs },
  priceColumn: {
    width: PRICE_COLUMN_WIDTH,
    alignItems: 'flex-end',
    justifyContent: 'flex-start',
    flexShrink: 0,
    gap: Spacing.xxs,
  },
  // Logical insets: the separator aligns under the row text in both
  // writing directions.
  separator: { marginStart: TEXT_COLUMN_INSET, marginEnd: Spacing.lg },
});
