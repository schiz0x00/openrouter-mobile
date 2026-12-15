/**
 * Models tab — the public catalog. Public endpoint, so not credential-gated.
 * Price is the point: per-million figures from per-token decimals; the `-1`
 * sentinel renders "Not priced", never "$0.00". Search/sort are pinned above
 * the virtualized list so they stay reachable at any scroll depth.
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
  useSyncExternalStore,
  type ComponentRef,
} from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  FlatList,
  InteractionManager,
  Platform,
  Pressable,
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
import { ScreenRefreshControl } from '../../components/ui/Screen';
import {
  queryKeys,
  settleOrPaused,
  useProviderIconsWithMeta,
  useModels,
} from '../../hooks/queries';
import { ApiError, retryAfterRemainingMs, toApiError } from '../../lib/api/errors';
import { subscribeWipeGeneration } from '../../lib/storage/clearAll';
import {
  getPublicRestoreSettled,
  subscribePublicRestoreSettled,
} from '../../lib/storage/restoreSettled';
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
    hint: 'Sorted by blended price per million tokens (1M in + 1M out), cheapest first; models without a complete price last',
  },
  {
    key: 'newest',
    label: 'Newest',
    hint: 'Sorted by date added, newest first; models without a date last',
  },
];

/** Delay before announcing the settled result count, so typing isn't talked over. */
const ANNOUNCE_DEBOUNCE_MS = 500;

/**
 * Fixed right-aligned price-column width so In/Out figures align down the list;
 * the name column takes the rest and wraps instead of truncating.
 */
const PRICE_COLUMN_WIDTH = 92;

/**
 * Scales the 92dp column at/above 1.3x font scale (capped at 150dp) so
 * large-type figures never truncate.
 */
export function priceColumnWidthForFontScale(fontScale: number): number {
  return fontScale >= 1.3
    ? Math.min(150, Math.ceil(PRICE_COLUMN_WIDTH * fontScale))
    : PRICE_COLUMN_WIDTH;
}

/** Stable key extractor (module scope keeps its identity across renders). */
function modelKeyExtractor(item: Model): string {
  return item.id;
}

/**
 * Stable viewability config; a fresh object per render churns VirtualizedList. Web-only in effect.
 */
const MODEL_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 50 };

/**
 * Fallback row height when the list reports no measured average: real rows are at least 80dp.
 */
const FALLBACK_ROW_HEIGHT = 80;

/** Caps the no-match echo at ~80 code points, never splitting a surrogate pair. */
export function truncatedSearchEcho(search: string): string {
  const trimmed = search.trim();
  // Slice by code point, not UTF-16 unit, so a surrogate pair is never split.
  const codePoints = Array.from(trimmed);
  return codePoints.length > 80 ? `${codePoints.slice(0, 79).join('')}…` : trimmed;
}

/** Shared empty haystack index, used until the first search builds a real one. */
const EMPTY_SEARCH_INDEX: ReadonlyMap<string, string> = new Map();

/** Vendor tile size from tokens (32 + 4), shared by the tile and the separator inset. */
const LOGO_SIZE = Spacing.xxxl + Spacing.xs;

/** Where a row's text column starts: gutter + tile + row gap. */
const TEXT_COLUMN_INSET = Spacing.lg + LOGO_SIZE + Spacing.md;

/** Shared model helpers — imported by model/[id].tsx so list and detail prices agree. */

/** `author/slug` -> `author`; strips a leading `~`. The `~/latest` edge keeps the full id. */
export function vendorOf(id: string): string {
  const head = id.split('/')[0];
  if (!head) return id;
  const stripped = head.replace(/^~/, '');
  return stripped.length > 0 ? stripped : id;
}

/** The `:free` variant of a model, which OpenRouter prices at zero. */
export function isFreeVariant(id: string): boolean {
  return id.endsWith(':free');
}

/**
 * Whether an id is usable: non-empty, whitespace-free, <=256 chars, no empty/dot
 * segments, no invisible format chars — mirroring `encodeModelId` so tappable
 * rows can actually load. Guards run before any `.split` on possibly non-strings.
 */
/**
 * Well-formed UTF-16 check: a lone surrogate passes char-class checks but throws
 * when percent-encoded (detail href / page URL building).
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
  // typeof first: a seed/other writer can hand back a non-string id.
  if (typeof id !== 'string' || !id || id.length > 256) return false;
  if (!isWellFormedString(id)) return false;
  if (/[\s\u0000-\u001F\u007F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\\%#?]/.test(id))
    return false;
  return id.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** The rows this list may render: usable ids only (see `isCatalogModelId`). */
export function usableCatalogModels(models: readonly Model[] | null | undefined): Model[] {
  if (!models) return [];
  // Guard rows themselves (null/non-object) and dedupe first-wins: duplicates
  // would key-collide, inflate counts, and desync from useModel's first match.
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

/** Display name: trimmed published name, or the id when missing/blank/non-string. */
export function modelDisplayName(model: Model): string {
  // typeof first: a non-string name has no .trim.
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
 * Per-token USD -> per-million. `null` (incl. the `-1` sentinel, negatives,
 * non-finite) means unknown, never zero; a returned 0 is a real free price.
 */
export function pricePerMillion(perToken: number | null | undefined): number | null {
  if (perToken === null || perToken === undefined || !Number.isFinite(perToken) || perToken < 0)
    return null;
  const result = perToken * 1_000_000;
  return Number.isFinite(result) ? result : null;
}

/**
 * Input + output per-million; `null` unless both sides are priced (a missing
 * side must not silently count as 0).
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
 * Searchable text per model: name, id, vendor, modalities, supported parameters.
 * Lowercased once per catalog in the screen memo.
 */
function searchHaystack(model: Model): string {
  // Only string entries of real arrays index here; seeds can hand back anything.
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
 * Best-effort focus return after the detail pop: iOS accessibility focus,
 * web DOM focus, Android announcement.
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
 * Rows stamp logos with this epoch, which advances only on an icon-map change
 * or error->success recovery — not on every identical refetch.
 */
export interface IconsRetryState {
  icons: ProviderIconMap;
  hasError: boolean;
  epoch: number;
}

export function resolveIconsRetryEpoch(
  prev: IconsRetryState,
  next: { icons: ProviderIconMap; hasError: boolean; epoch: number }
): number {
  if (prev.icons !== next.icons || (prev.hasError && !next.hasError)) return next.epoch;
  return prev.epoch;
}

/**
 * Rendered inside `Screen` (the only place its refresh-disabled state is
 * readable); delegates to `ScreenRefreshControl`, forwarding children so
 * Android's ScrollView keeps the list.
 */
const ModelsRefreshControl = memo(function ModelsRefreshControl({
  refreshing,
  onRefresh,
  title,
  children,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  /** §6.9 data-age title, shown while enabled (see `ScreenProps`). */
  title?: string;
  children?: React.ReactNode;
}) {
  return (
    <ScreenRefreshControl refreshing={refreshing} onRefresh={onRefresh} title={title}>
      {children}
    </ScreenRefreshControl>
  );
});

/** The shared "Try again" remedy for the catalog-empty states. */
function CatalogRetryButton({
  onPress,
  loading,
  disabled,
}: {
  onPress: () => void;
  loading: boolean;
  disabled: boolean;
}) {
  return (
    <Button
      label="Try again"
      variant="secondary"
      onPress={onPress}
      loading={loading}
      disabled={disabled}
    />
  );
}

/** Font scale sanitized for layout math (fall back to 1 when not finite/positive). */
function sanitizedFontScale(fontScale: number): number {
  return Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
}

/* --------------------------------------------------------------- screen -- */

export default function ModelsScreen() {
  const theme = useTheme();
  const router = useRouter();
  // This block is a non-scroll sibling, so it owes the top inset Screen's column
  // didn't spend (edgeTop - top). The list's inset adjustment is "never" below.
  const screenInsets = useScreenInsets();
  const pinnedTopPadding = Math.max(0, screenInsets.edgeTop - screenInsets.top);

  // Largest read: restored from disk if stored, else read once this tab warms.
  const modelsWarm = useTabWarm(10_000);
  const query = useModels(modelsWarm);
  const online = useIsOnline();
  // One subscription threaded to rows instead of ~50; defaults to focused at root.
  const isFocused = useTabFocused();
  // Live font scale: busts row memos once per change via derived props.
  const fontScale = useDisplayFontScale();
  // While restore is unsettled, pending+offline may still hydrate — don't flash
  // a confident offline state over a catalog that appears seconds later.
  const restoreSettled = useSyncExternalStore(
    subscribePublicRestoreSettled,
    getPublicRestoreSettled,
    getPublicRestoreSettled
  );
  const scaledFootnoteLineHeight = useScaledLineHeight(theme.type.footnote.lineHeight);
  const models = query.data;

  // Drop unusable ids before counting/searching/rendering, so the count line only
  // claims models the list can show.
  const catalogModels = useMemo(() => usableCatalogModels(models), [models]);

  // One icon map for the whole list, hoisted to the screen (one observer, not per
  // row). The meta hook surfaces its error for the refresh gate below.
  const {
    icons,
    dataUpdatedAt: iconsUpdatedAt,
    error: iconsError,
  } = useProviderIconsWithMeta(modelsWarm);

  // Gated epoch: advances only on map change or error->success recovery.
  const [iconsRetryEpoch, setIconsRetryEpoch] = useState(iconsUpdatedAt);
  const prevIconsRetryRef = useRef<IconsRetryState>({
    icons,
    hasError: iconsError != null,
    epoch: iconsUpdatedAt,
  });
  useEffect(() => {
    const prev = prevIconsRetryRef.current;
    const next = { icons, hasError: iconsError != null, epoch: iconsUpdatedAt };
    prevIconsRetryRef.current = next;
    const resolved = resolveIconsRetryEpoch(prev, next);
    setIconsRetryEpoch((current) => (current === resolved ? current : resolved));
  }, [icons, iconsError, iconsUpdatedAt]);

  // Offline refetches pause (isFetching false): latch until settleOrPaused reports
  // settled-or-paused. Also invalidate provider icons so failed logos recover.
  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);
  const handleRefresh = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    // The handler itself refuses during a Retry-After wait — disabling callers alone
    // leaves Try again buttons live-looking no-ops.
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) return;
    // Icons half of the same wait (refreshDisabledUntil counts both reads).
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

  // Opened-row id + mounted row nodes by id, for focus return on pop. One stable
  // two-arg register callback so row memos hold.
  const rowNodesRef = useRef(new Map<string, ComponentRef<typeof Pressable> | null>());
  const lastOpenedIdRef = useRef<string | null>(null);
  // Web roving tabindex: exactly one mounted row (the anchor) is a tab stop,
  // committed only once its row actually holds focus.
  const [rowAnchorIndex, setRowAnchorIndex] = useState(0);
  // Synced from `visible` by the effect below (declared here, above the
  // handlers that read it, rather than beside its later memo).
  const visibleRef = useRef<Model[]>([]);
  // Unmounted focus targets wait here until they mount (registerRowNode fulfils).
  // Cleared when superseded, on search/sort change, blur, and unmount.
  const pendingFocusIdRef = useRef<string | null>(null);
  const clearPendingFocus = useCallback(() => {
    pendingFocusIdRef.current = null;
  }, []);
  useEffect(
    () => () => {
      pendingFocusIdRef.current = null;
    },
    []
  );
  useEffect(() => {
    if (!isFocused) pendingFocusIdRef.current = null;
  }, [isFocused]);
  const registerRowNode = useCallback((id: string, node: ComponentRef<typeof Pressable> | null) => {
    if (node) rowNodesRef.current.set(id, node);
    else rowNodesRef.current.delete(id);
    if (!node || pendingFocusIdRef.current !== id) return;
    // The pending target just mounted: commit the anchor and focus it
    // now, in the same commit its node registered.
    pendingFocusIdRef.current = null;
    const index = visibleRef.current.findIndex((m) => m.id === id);
    if (index < 0) return;
    setRowAnchorIndex(index);
    (node as { focus?: () => void }).focus?.();
  }, []);

  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [freeOnly, setFreeOnly] = useState(false);

  // Local controls must not outlive the credential: a pasted secret in the search
  // field isn't reachable by disk/cache wipes — reset on epoch change and on wipe.
  const credentialEpoch = useCredentialEpoch();
  const resetLocalControls = useCallback(() => {
    setSearch('');
    setSortKey('name');
    setFreeOnly(false);
    // Reset reorders to the full name-sorted catalog: return to top, drop parked focus.
    lastOpenedIdRef.current = null;
    pendingFocusIdRef.current = null;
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

  // Deferred so typing stays responsive; the list re-renders one frame behind.
  const deferredSearch = useDeferredValue(search);
  // Whitespace-split AND semantics; one joined string keeps the memo key stable.
  const needle = deferredSearch.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');

  // Haystack index built lazily on first search, keyed on catalog + hasNeedle
  // (not term content), so typing never rebuilds it.
  const hasNeedle = needle.length > 0;
  const searchIndex = useMemo<ReadonlyMap<string, string>>(() => {
    if (!hasNeedle) return EMPTY_SEARCH_INDEX;
    const built = new Map<string, string>();
    for (const model of catalogModels) built.set(model.id, searchHaystack(model));
    return built;
  }, [catalogModels, hasNeedle]);

  // Pre-sorted orders built once per catalog, lazily per sort key; the price
  // decoration is likewise lazy and only built for the price key.
  const catalog = useMemo(() => {
    const cache = new Map<SortKey, Model[]>();
    let decorated: readonly { model: Model; price: number }[] | null = null;
    const sortedFor = (key: SortKey): Model[] => {
      const hit = cache.get(key);
      if (hit) return hit;
      let sorted: Model[];
      if (key === 'price') {
        // Sort on the precomputed decoration; tiebreak by name collator.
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
    // While blurred, hold raw catalog order — NativeTabs mounts this tab at launch,
    // and sorting here would spend the startup burst on invisible work.
    if (!isFocused) return catalogModels;
    // Dedupe tokens, no cap: every word counts (the input cap bounds the total).
    const tokens = needle ? [...new Set(needle.split(' '))] : [];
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
  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  // Pay the name sort while hidden and idle so the first focused render is paint-only.
  useEffect(() => {
    if (isFocused || catalogModels.length === 0) return;
    const handle = InteractionManager.runAfterInteractions(() => {
      catalog.sortedFor(sortKey);
    });
    return () => handle.cancel();
  }, [catalog, catalogModels, isFocused, sortKey]);

  // Web roving tabindex: Arrow/Home/End move focus between mounted neighbours.
  const focusRowAtIndex = useCallback((index: number) => {
    const list = visibleRef.current;
    if (list.length === 0) return;
    const clamped = Math.max(0, Math.min(index, list.length - 1));
    const target = list[clamped];
    if (!target) return;
    const node = rowNodesRef.current.get(target.id);
    if (node) {
      // Mounted: focus first, then commit the anchor — the anchor
      // only ever names a row that actually holds focus.
      pendingFocusIdRef.current = null;
      (node as { focus?: () => void }).focus?.();
      setRowAnchorIndex(clamped);
      return;
    }
    // Past the rendered window: park the target and scroll; the anchor commits only
    // when the row mounts and takes focus.
    pendingFocusIdRef.current = target.id;
    listRef.current?.scrollToIndex({ index: clamped, animated: false });
  }, []);
  // Fulfil a parked focus iff its row has mounted. Never scrollToIndex from inside
  // onScrollToIndexFailed — it fires synchronously inside that call (re-entry loop).
  const fulfilPendingFocus = useCallback(() => {
    const pendingId = pendingFocusIdRef.current;
    if (!pendingId) return;
    const node = rowNodesRef.current.get(pendingId);
    const index = visibleRef.current.findIndex((m) => m.id === pendingId);
    if (index < 0) {
      pendingFocusIdRef.current = null;
      return;
    }
    if (!node) return;
    pendingFocusIdRef.current = null;
    setRowAnchorIndex(index);
    (node as { focus?: () => void }).focus?.();
  }, []);
  // Retry a parked focus when content grows and the list may have measured enough.
  const retryPendingFocus = useCallback(() => {
    if (!pendingFocusIdRef.current) return;
    fulfilPendingFocus();
    const pendingId = pendingFocusIdRef.current;
    if (!pendingId) return;
    const index = visibleRef.current.findIndex((m) => m.id === pendingId);
    if (index < 0) {
      pendingFocusIdRef.current = null;
      return;
    }
    listRef.current?.scrollToIndex({ index, animated: false });
  }, [fulfilPendingFocus]);
  const handleScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number; highestMeasuredFrameIndex: number }) => {
      const list = visibleRef.current;
      if (info.index >= list.length - 1) {
        listRef.current?.scrollToEnd({ animated: false });
      } else {
        // Use the list's measured average row height (80dp floor), not a flat estimate.
        const rowHeight =
          Number.isFinite(info.averageItemLength) && info.averageItemLength > 0
            ? info.averageItemLength
            : FALLBACK_ROW_HEIGHT;
        listRef.current?.scrollToOffset({ offset: info.index * rowHeight, animated: false });
      }
      // The offset/end scroll mounts a new window; fulfil now if the target registered.
      // Fulfil only — never scroll again from in here (see fulfilPendingFocus).
      fulfilPendingFocus();
    },
    [fulfilPendingFocus]
  );
  const handleRowKeyDown = useCallback(
    (id: string, e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
      if (e.repeat) return;
      const list = visibleRef.current;
      const current = list.findIndex((m) => m.id === id);
      if (current < 0) return;
      // A fresh keydown supersedes any parked focus target;
      // `focusRowAtIndex` below re-parks one if this key needs it.
      pendingFocusIdRef.current = null;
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
  // Keep the anchor in the viewable window while scrolling (web wheel/trackpad).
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

  // Double-tap guard: lock synchronously before push; release on refocus or timeout.
  const openLockRef = useRef(false);
  const openLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!isFocused) return;
    openLockRef.current = false;
    if (openLockTimerRef.current) {
      clearTimeout(openLockTimerRef.current);
      openLockTimerRef.current = null;
    }
    // Return focus to the opened row on refocus; consumed once, dropped if unmounted.
    const openedId = lastOpenedIdRef.current;
    if (openedId === null) return;
    lastOpenedIdRef.current = null;
    // Web: route via focusRowAtIndex so the roving anchor moves with focus.
    if (Platform.OS === 'web') {
      const openedIndex = visibleRef.current.findIndex((m) => m.id === openedId);
      if (openedIndex >= 0) {
        focusRowAtIndex(openedIndex);
        return;
      }
    }
    const node = rowNodesRef.current.get(openedId);
    if (!node) return;
    const opened = catalogModels.find((model) => model.id === openedId);
    focusRowNode(node, opened ? modelDisplayName(opened) : openedId);
  }, [catalogModels, isFocused, focusRowAtIndex]);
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

  // Reorders/refilters land at the top — sort, free-only, clear/submit, and the
  // settled search change; not per raw keystroke.
  const handleSortChange = useCallback(
    (key: SortKey) => {
      clearPendingFocus();
      setSortKey(key);
      scrollToTop();
    },
    [scrollToTop, clearPendingFocus]
  );

  const handleFreeOnlyChange = useCallback(
    (next: boolean) => {
      clearPendingFocus();
      setFreeOnly(next);
      scrollToTop();
    },
    [scrollToTop, clearPendingFocus]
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
    clearPendingFocus();
    setSearch('');
    scrollToTop();
    focusSearchInput();
  }, [scrollToTop, focusSearchInput, clearPendingFocus]);

  const clearFilters = useCallback(() => {
    clearPendingFocus();
    setSearch('');
    setFreeOnly(false);
    scrollToTop();
    focusSearchInput();
  }, [scrollToTop, focusSearchInput, clearPendingFocus]);

  // focused/online deliberately not row props: they'd defeat every row memo.
  // VendorLogo subscribes itself via its signalling wrapper instead.
  const effectiveAnchorIndex = Math.max(
    0,
    Math.min(rowAnchorIndex, Math.max(0, visible.length - 1))
  );
  const renderItem = useCallback(
    ({ item, index }: { item: Model; index: number }) => (
      <ModelRow
        model={item}
        icons={icons}
        iconsUpdatedAt={iconsRetryEpoch}
        fontScale={fontScale}
        webTabbable={Platform.OS === 'web' && index === effectiveAnchorIndex}
        onRowKeyDown={handleRowKeyDown}
        onPress={openModel}
        rowRef={registerRowNode}
      />
    ),
    [
      icons,
      iconsRetryEpoch,
      fontScale,
      effectiveAnchorIndex,
      handleRowKeyDown,
      openModel,
      registerRowNode,
    ]
  );

  const totalCount = catalogModels.length;
  // Raw answer before unusable rows drop: empty vs all-unusable vs no-match are
  // three causes with three remedies.
  const rawCount = models?.length ?? 0;
  const priceColumnWidth = priceColumnWidthForFontScale(fontScale);
  const modelNoun = totalCount === 1 ? 'model' : 'models';
  const filtering = needle.length > 0 || freeOnly;
  /**
   * Count line, or `null` while no read has answered — a failed first read
   * must not claim "0 models in the catalog".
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

  // Caption is the count line alone; FreshnessNote owns the age tick.
  const titleCaption =
    countLine === null
      ? query.isError
        ? 'The catalog did not load'
        : restoreSettled && query.data === undefined && (!online || query.fetchStatus === 'paused')
          ? 'Offline — the catalog has not loaded'
          : 'Loading the public catalog'
      : countLine;

  // Announce the settled count after a typing pause (live regions don't speak on iOS).
  const lastAnnounced = useRef<string | null>(null);
  useEffect(() => {
    if (!filtering || countLine === null) {
      lastAnnounced.current = null;
      return;
    }
    // While blurred, visible holds raw order — announcing it would mislead.
    if (!isFocused) return;
    if (lastAnnounced.current === countLine) return;
    const timer = setTimeout(() => {
      lastAnnounced.current = countLine;
      announce(countLine);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [countLine, filtering, isFocused]);

  // Settled (deferred) search change returns to top; mount does not scroll.
  const previousNeedleRef = useRef(needle);
  useEffect(() => {
    if (needle === previousNeedleRef.current) return;
    previousNeedleRef.current = needle;
    // A settled search change refilters the list: a parked web focus
    // target may no longer exist in this result.
    pendingFocusIdRef.current = null;
    scrollToTop();
  }, [needle, scrollToTop]);

  // Later Retry-After deadline of the two reads refresh re-asks; the pull and
  // Try again buttons stay disabled until it retires.
  const refreshDisabledUntil =
    Math.max(
      query.error ? (toApiError(query.error).retryAfterUntil ?? 0) : 0,
      iconsError ? (toApiError(iconsError).retryAfterUntil ?? 0) : 0
    ) || undefined;

  // Self-retiring wake at the deadline, or the disabled states never clear.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (refreshDisabledUntil === undefined) return;
    const remaining = refreshDisabledUntil - Date.now();
    const timer = setTimeout(() => setNowTick(Date.now()), Math.max(remaining, 0));
    return () => clearTimeout(timer);
  }, [refreshDisabledUntil]);
  const refreshCoolingDown = refreshDisabledUntil !== undefined && nowTick < refreshDisabledUntil;

  // Catalog-empty vs all-unusable empties: neither borrows no-match copy or remedy.
  const catalogEmptyState = useMemo(
    () => (
      <EmptyState
        compact
        title="The catalog came back empty"
        body="OpenRouter returned no models. That is the server's answer, not a filter — tap Try again or pull to refresh to ask again."
        action={
          <CatalogRetryButton
            onPress={() => void handleRefresh()}
            loading={manualRefreshing || query.isFetching}
            disabled={refreshCoolingDown || query.fetchStatus === 'paused'}
          />
        }
      />
    ),
    [handleRefresh, manualRefreshing, query.isFetching, query.fetchStatus, refreshCoolingDown]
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
          <CatalogRetryButton
            onPress={() => void handleRefresh()}
            loading={manualRefreshing || query.isFetching}
            disabled={refreshCoolingDown || query.fetchStatus === 'paused'}
          />
        }
      />
    ),
    [
      handleRefresh,
      rawCount,
      manualRefreshing,
      query.isFetching,
      query.fetchStatus,
      refreshCoolingDown,
    ]
  );

  // Stable FlatList chrome identities so keystrokes don't reconcile those cells.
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
            {/* Rows label their own In/Out lines; the header states the unit
                once, on one line, right-aligned over the figures. */}
            <View style={[styles.columnHeaderPrice, { minWidth: priceColumnWidth }]}>
              <Text variant="overline" tone="tertiary" numberOfLines={1}>
                Per 1M tokens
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
  // Native control is the Screen descendant above; this memo keeps its identity
  // stable. refreshTitle names the data age while enabled.
  const refreshTitle = query.dataUpdatedAt > 0 ? formatLastUpdated(query.dataUpdatedAt) : undefined;
  const refreshControl = useMemo(
    () => (
      <ModelsRefreshControl
        refreshing={refreshing}
        onRefresh={handleRefresh}
        title={refreshTitle}
      />
    ),
    [refreshing, handleRefresh, refreshTitle]
  );
  const listEmpty = useMemo(() => {
    if (countLine === null) {
      if (
        // Restore still in flight: show the skeleton, not a confident offline error.
        restoreSettled &&
        query.data === undefined &&
        isOfflinePending(query.isPending, query.fetchStatus, online)
      ) {
        return (
          <ErrorState
            announceOnMount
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
            announceOnMount
            compact
            error={query.error}
            onRetry={() => void handleRefresh()}
            // Non-retryable kinds render no ErrorState button — offer an in-flow remedy.
            remedyAction={
              apiError.retryable ? undefined : (
                <CatalogRetryButton
                  onPress={() => void handleRefresh()}
                  loading={manualRefreshing || query.isFetching}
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
              ? 'Search checks the name, id, vendor, modalities and supported parameters. Clearing both search and Free only (button below) shows the full catalog again.'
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
    restoreSettled,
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
      refreshTitle={refreshTitle}
    >
      {/**
       * Pinned title + search + sort: heading first in tab order; controls stay
       * reachable at any scroll depth. FreshnessNote ticks on its own clock.
       */}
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
          // Reserve the box FreshnessNote renders (44dp on web, footnote line native).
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
        // The pinned block above clears the top inset; UIKit must not also pad this list.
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
        // Web-only (roving-anchor repair); on native it costs per-scroll-frame work.
        onViewableItemsChanged={Platform.OS === 'web' ? handleViewableItemsChanged : undefined}
        viewabilityConfig={Platform.OS === 'web' ? MODEL_VIEWABILITY_CONFIG : undefined}
        onContentSizeChange={retryPendingFocus}
        onScrollToIndexFailed={handleScrollToIndexFailed}
      />
    </Screen>
  );
}

/* ------------------------------------------------------------- skeleton -- */

/**
 * Loading rows mirroring ModelRow's box (tile, two-line text, price column,
 * chevron lane) so data arrival doesn't shift the list.
 */
function CatalogSkeletonList() {
  const theme = useTheme();
  const skeletonFontScale = useDisplayFontScale();
  const skeletonPriceWidth = priceColumnWidthForFontScale(skeletonFontScale);
  // Scale heights by the sanitized font scale so skeletons match real rows at large type.
  const safeScale = sanitizedFontScale(skeletonFontScale);
  const bodyLineHeight = theme.type.body.lineHeight * safeScale;
  const captionLineHeight = theme.type.caption.lineHeight * safeScale;
  const calloutLineHeight = theme.type.callout.lineHeight * safeScale;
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
          {/** Invisible chevron lane: keeps the price block over the figures' column. */}
          <View testID="skeleton-chevron-placeholder" style={styles.skeletonChevron} />
        </View>
      ))}
    </SkeletonPulse>
  );
}

/* ------------------------------------------------------------------ row -- */

/**
 * Fields an override can reprice. Condition fields (thresholds, UTC windows)
 * name when, never what — so they don't qualify a price.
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

/** Whether one raw override entry carries a real price under a price key. */
function overrideEntryIsPriced(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  return OVERRIDE_PRICE_KEYS.some((key) => {
    const value = (entry as Record<string, unknown>)[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  });
}

const OVERRIDE_WEEKDAY_NAMES = new Set([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
]);

/**
 * Whether an override carries an expressible condition (token threshold, UTC
 * window, weekday). None means it reprices every request.
 */
function overrideEntryHasExpressibleCondition(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const record = entry as Record<string, unknown>;
  const threshold = record.min_prompt_tokens;
  if (typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0) return true;
  if (
    (record.utc_start !== null && record.utc_start !== undefined) ||
    (record.utc_end !== null && record.utc_end !== undefined)
  ) {
    return true;
  }
  if (Array.isArray(record.utc_days)) {
    return record.utc_days.some(
      (day) => typeof day === 'string' && OVERRIDE_WEEKDAY_NAMES.has(day.trim().toLowerCase())
    );
  }
  return false;
}

/**
 * One catalog row. Hand-built (not ListRow) for the fixed-width tabular price
 * column: figures align down the list and the name wraps instead of truncating.
 * Memoized — every prop is identity-stable across keystrokes.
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
  /** Gated retry epoch forwarded as the logo's `retryKey`. */
  iconsUpdatedAt: number;
  /** Live font scale from the screen root (one subscription, not one per row). */
  fontScale: number;
  /** Web roving-tabindex anchor row. */
  webTabbable: boolean;
  /** Web Arrow/Home/End navigation (stable, screen-owned). */
  onRowKeyDown: (
    id: string,
    e: { key: string; preventDefault?: () => void; repeat?: boolean }
  ) => void;
  onPress: (id: string) => void;
  /** Host-node registry for return-focus (stable, screen-owned). */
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
  // A priced override reprices matching requests above the $0 base. "At base rate"
  // needs a conditional priced override and no unconditional one.
  const overrideEntries = Array.isArray(pricingRecord.overrides) ? pricingRecord.overrides : [];
  const pricedOverrideEntries = overrideEntries.filter(overrideEntryIsPriced);
  const hasConditionalPricedOverride = pricedOverrideEntries.some(
    overrideEntryHasExpressibleCondition
  );
  const hasUnconditionalPricedOverride = pricedOverrideEntries.some(
    (entry) => !overrideEntryHasExpressibleCondition(entry)
  );
  const freeAtBaseRate = hasConditionalPricedOverride && !hasUnconditionalPricedOverride;
  const context = formatContextLength(model.context_length);
  // No free marker in the subtitle: the price column carries "Free"; qualifiers go
  // to the spoken label and the caption under "Free".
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
        ? hasUnconditionalPricedOverride
          ? 'base rate $0 per 1M tokens, priced override applies to all requests'
          : freeAtBaseRate && hasSurcharge
            ? 'free per token at base rate'
            : freeAtBaseRate
              ? 'free at base rate'
              : hasSurcharge
                ? 'free per token'
                : 'free'
        : `input ${formatPricePer1M(input)}, output ${formatPricePer1M(output)}, per 1M tokens`;
  // Large Dynamic Type: price column scales, name uncaps — rows grow, never truncate.
  const largeType = fontScale >= 1.3;
  const rowPriceColumnWidth = priceColumnWidthForFontScale(fontScale);
  // Reserve the paid pair's height so single-line states don't float below the In line.
  const scaledCalloutLineHeight = theme.type.callout.lineHeight * sanitizedFontScale(fontScale);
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
          ? // `outlineOffset: -2`: catalog rows are full-bleed, so a
            // Inset ring (offset -2): an outset ring loses its sides off-viewport.
            {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineOffset: -2,
              outlineStyle: 'solid' as const,
            }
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
            // Known side as the callout line, missing side as a muted dash caption; the full
            // sentence reaches assistive tech via the spoken label.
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
            hasUnconditionalPricedOverride ? (
              // Unconditional priced override: no request pays $0, so drop the Free claim entirely.
              <>
                <Text variant="callout" tone="primary" tabular>
                  Base rate $0
                </Text>
                <Text variant="caption" tone="tertiary" tabular>
                  Priced override applies to all requests
                </Text>
              </>
            ) : (
              <>
                <Text variant="callout" tone="success" tabular>
                  Free
                </Text>
                {freeAtBaseRate && hasSurcharge ? (
                  <>
                    <Text variant="caption" tone="tertiary" tabular>
                      per token
                    </Text>
                    <Text variant="caption" tone="tertiary" tabular>
                      at base rate
                    </Text>
                  </>
                ) : freeAtBaseRate ? (
                  <Text variant="caption" tone="tertiary" tabular>
                    at base rate
                  </Text>
                ) : hasSurcharge ? (
                  <Text variant="caption" tone="tertiary" tabular>
                    per token
                  </Text>
                ) : null}
              </>
            )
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
        {/** Static disclosure glyph; offset matches the logo's first-line offset. */}
        <RowChevron size={16} tone="tertiary" style={styles.chevronOffset} />
      </View>
    </Pressable>
  );
});

/** Hairline inset to the text column, starting under the name rather than the tile. */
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
 * Shared pill surface: fixed 1.5pt border (accent selected / borderStrong not,
 * so selection never shifts layout); pressed/hover resolved per level.
 */
export function pillStyle(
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
    pressed || hovered
      ? selected
        ? { borderColor: theme.colors.accentPressed }
        : { backgroundColor: theme.colors.surfacePressedSunken }
      : null,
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
 * Wrapping pill row (fits phone widths a Segmented wouldn't). Web: one roving
 * tab stop with Arrow/Home/End/Space, the Segmented idiom.
 */
function SortControl({ value, onChange }: { value: SortKey; onChange: (key: SortKey) => void }) {
  const theme = useTheme();
  const selectedIndex = SORT_OPTIONS.findIndex((option) => option.key === value);
  const pillRefs = useRef<({ focus?: () => void } | null)[]>([]);

  const applySelection = useCallback(
    (key: SortKey) => {
      void haptics.selection();
      onChange(key);
    },
    [onChange]
  );
  const selectAt = useCallback(
    (index: number) => {
      const option = SORT_OPTIONS[index];
      if (!option) return;
      applySelection(option.key);
      if (Platform.OS === 'web') pillRefs.current[index]?.focus?.();
    },
    [applySelection]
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
            onPress={() => applySelection(option.key)}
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
                      applySelection(option.key);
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
            // Label is the option name; hint is its explanation.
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
 * Toggle beside the sort radios; combines with any sort/search. Filters on
 * the `:free` suffix alone.
 */
function FreeOnlyPill({
  active,
  onChange,
}: {
  active: boolean;
  onChange: (next: boolean) => void;
}) {
  const theme = useTheme();
  const toggle = useCallback(() => {
    void haptics.selection();
    onChange(!active);
  }, [active, onChange]);

  return (
    <Pressable
      onPress={toggle}
      accessibilityRole="checkbox"
      {...(Platform.OS === 'web'
        ? ({
            tabIndex: 0,
            'aria-checked': active,
            onKeyDown: (e: { key: string; preventDefault?: () => void; repeat?: boolean }) => {
              if (e.key === ' ' && !e.repeat) {
                e.preventDefault?.();
                toggle();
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
  // List carries its own gutter (outside Screen's scroll container); 640 cap mirrors Screen.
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
  // Stacked: the four sort chips get the full width (one line at default type,
  // wrapping only at large type) and Free only sits on its own line beneath.
  controlsRow: { gap: Spacing.sm, alignItems: 'flex-start' },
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
  // Right edge compensates for the chevron lane so it lands over the figures.
  columnHeaderPrice: {
    alignItems: 'flex-end',
    flexShrink: 0,
    marginEnd: Spacing.lg + Spacing.md,
  },
  // Header row already has the lg gutter; offset is tile + gap only.
  columnHeaderModel: { marginStart: LOGO_SIZE + Spacing.md },
  // Box-for-box with `row` so skeletons don't shift the list when data lands.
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
  // Same 16dp box as the real chevron, keeping the price block aligned.
  skeletonChevron: { width: 16, height: 16, flexShrink: 0 },
  // The chevron's optical first-line offset, matching `logoOffset`.
  chevronOffset: { marginTop: Spacing.xxs },
  sortRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, alignSelf: 'stretch' },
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
    // flex-start: price column reserves two-line height; logo takes its optical offset.
    // minHeight is a floor, never a frame, so large type grows the row.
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
