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

import { useIsFocused, useRouter } from 'expo-router';
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { VendorLogo } from '../../components/VendorLogo';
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
  useScreenInsets,
} from '../../components/ui';
import { FreshnessNote } from '../../components/FreshnessNote';
import { useProviderIcons, useModels } from '../../hooks/queries';
import { ApiError, toApiError } from '../../lib/api/errors';
import { useIsOnline, useTabWarm } from '../../hooks/useTabWarm';
import type { ProviderIconMap } from '../../lib/catalog/vendorLogos';
import type { Model } from '../../lib/api/schemas';
import { formatInteger, formatPricePer1M, formatTokens } from '../../lib/format/numbers';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import { Spacing, type Theme } from '../../theme/tokens';

type SortKey = 'name' | 'context' | 'price' | 'newest';

const SORT_OPTIONS: readonly { key: SortKey; label: string; hint: string }[] = [
  { key: 'name', label: 'Name', hint: 'Sorted alphabetically by model name' },
  { key: 'context', label: 'Context', hint: 'Sorted by context window, largest first' },
  {
    key: 'price',
    label: 'Price',
    hint: 'Sorted by input and output price per million tokens, cheapest first',
  },
  { key: 'newest', label: 'Newest', hint: 'Sorted by date added, newest first' },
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
 * is stacked (`In $x` over `Out $y`), so each line is short enough to fit
 * ~92dp even at large Dynamic Type sizes, where neither line ellipsises:
 * the name wraps instead of the digits being truncated. (The previous
 * single-line `$x / $y` needed a 144dp column that crushed the name to
 * ~96dp on a 360dp phone.)
 */
const PRICE_COLUMN_WIDTH = 92;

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
export function isCatalogModelId(id: string): boolean {
  if (!id || id.length > 256) return false;
  if (/[\s\u0000-\u001F\u007F؜‎‏‪-‮⁦-⁩\\%#?]/.test(id)) return false;
  return id.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** The rows this list may render: usable ids only (see `isCatalogModelId`). */
export function usableCatalogModels(models: readonly Model[] | null | undefined): Model[] {
  if (!models) return [];
  return models.filter((model) => isCatalogModelId(model.id));
}

/**
 * The name a row shows (and sorts/announces by): the published name trimmed,
 * or the id when the name is missing *or blank*. `??` alone let `''`/`'  '`
 * through as an empty tappable row — the schema now normalises blank names
 * to absent, but a cached or fixture row can still carry one.
 */
export function modelDisplayName(model: Model): string {
  const name = model.name?.trim();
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
 * model — and is kept distinct from `null` all the way to the UI.
 */
export function pricePerMillion(perToken: number | null | undefined): number | null {
  if (perToken === null || perToken === undefined || !Number.isFinite(perToken)) return null;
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
  const modalities = [
    ...(model.architecture?.input_modalities ?? []),
    ...(model.architecture?.output_modalities ?? []),
  ];
  return [
    model.name?.trim() ?? '',
    model.id,
    vendorOf(model.id),
    ...modalities,
    ...(model.supported_parameters ?? []),
  ]
    .join(' ')
    .toLowerCase();
}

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
  const icons = useProviderIcons(modelsWarm);

  const listRef = useRef<FlatList<Model>>(null);
  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);

  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [freeOnly, setFreeOnly] = useState(false);

  // Keeps typing responsive on a 458-item filter; the list re-renders one
  // frame behind the keystroke, which is imperceptible and much cheaper than
  // re-filtering on every character.
  const deferredSearch = useDeferredValue(search);
  // Whitespace-split AND semantics (keys-models#9): every token must match,
  // so "gpt 4o" finds GPT-4o and "free vision tools" narrows by capability.
  // Kept as one joined string so the filter memo keys on its value, not on a
  // fresh array identity per render.
  const needle = deferredSearch.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');

  // The per-model haystack index, built lazily on the first non-empty search
  // term (never at launch in this possibly-blurred tab, and never per
  // keystroke) and cached per catalog answer. Held in state — adjusted
  // during render when the catalog identity moves on — rather than in a ref
  // read during render.
  const [searchIndexCache, setSearchIndexCache] = useState<{
    models: Model[];
    index: Map<string, string>;
  } | null>(null);
  let searchIndex: ReadonlyMap<string, string>;
  if (needle.length > 0 && searchIndexCache?.models !== catalogModels) {
    const built = new Map<string, string>();
    for (const model of catalogModels) built.set(model.id, searchHaystack(model));
    searchIndex = built;
    setSearchIndexCache({ models: catalogModels, index: built });
  } else {
    searchIndex = searchIndexCache?.index ?? EMPTY_SEARCH_INDEX;
  }

  // Pre-sorted catalog orders, built once per catalog answer — never per
  // keystroke. Each row is decorated once with its blended price (unpriced
  // sorts last via Infinity), and each sort order is computed lazily on
  // first selection and cached, so catalog load pays no sorts the user never
  // asked for. Name collation goes through one module-scope `Intl.Collator`
  // (`compareModels`) instead of a fresh collator per `localeCompare` call.
  const catalog = useMemo(() => {
    const decorated = catalogModels.map((model) => ({
      model,
      price: blendedPerMillion(model) ?? Number.POSITIVE_INFINITY,
    }));
    const cache = new Map<SortKey, Model[]>();
    const sortedFor = (key: SortKey): Model[] => {
      const hit = cache.get(key);
      if (hit) return hit;
      // Price sorts on the precomputed decoration (no per-comparison
      // recompute); every other key delegates to `compareModels`. The price
      // tiebreak is the same collator ordering `compareModels` uses.
      const sorted =
        key === 'price'
          ? [...decorated]
              .sort((a, b) => {
                if (a.price === b.price) {
                  return compareModels(a.model, b.model, 'name');
                }
                return a.price < b.price ? -1 : 1;
              })
              .map((d) => d.model)
          : [...decorated].sort((a, b) => compareModels(a.model, b.model, key)).map((d) => d.model);
      cache.set(key, sorted);
      return sorted;
    };
    return { sortedFor };
  }, [catalogModels]);

  // Filtering preserves order, so the visible list is a pure filter over the
  // pre-sorted array — no sort on any keystroke.
  const visible = useMemo(() => {
    const tokens = needle ? needle.split(' ') : [];
    const sorted = catalog.sortedFor(sortKey);
    if (tokens.length === 0) {
      return freeOnly ? sorted.filter((m) => isFreeVariant(m.id)) : sorted;
    }
    return sorted.filter((model) => {
      if (freeOnly && !isFreeVariant(model.id)) return false;
      const haystack = searchIndex.get(model.id) ?? '';
      return tokens.every((token) => haystack.includes(token));
    });
  }, [catalog, needle, searchIndex, sortKey, freeOnly]);

  // Double-tap guard: on a slow device the first tap's transition can lag
  // enough that a second tap reads as "that missed" and pushes the same
  // detail screen twice. The lock is set synchronously before the push,
  // cleared when this tab regains focus (the user has come back from the
  // detail screen, so a new tap is deliberate again), and failsafes on a
  // timeout in case the push never navigates.
  const openLockRef = useRef(false);
  const openLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFocused = useIsFocused();
  useEffect(() => {
    if (!isFocused) return;
    openLockRef.current = false;
    if (openLockTimerRef.current) {
      clearTimeout(openLockTimerRef.current);
      openLockTimerRef.current = null;
    }
  }, [isFocused]);
  const openModel = useCallback(
    (id: string) => {
      if (openLockRef.current) return;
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

  const renderItem = useCallback(
    ({ item }: { item: Model }) => <ModelRow model={item} icons={icons} onPress={openModel} />,
    [icons, openModel]
  );

  const totalCount = catalogModels.length;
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
    if (lastAnnounced.current === countLine) return;
    const timer = setTimeout(() => {
      lastAnnounced.current = countLine;
      announce(countLine);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [countLine, filtering]);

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

  return (
    <Screen
      scroll={false}
      testID="models-screen"
      onRefresh={() => void query.refetch()}
      refreshing={query.isRefetching}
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
          <View style={{ minHeight: theme.type.footnote.lineHeight }} />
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
          placeholder="Search name, id, vendor or capability"
          returnKeyType="search"
          testID="models-search"
        />
        <View style={styles.controlsRow}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.sortScroll}>
            <SortControl value={sortKey} onChange={handleSortChange} />
          </ScrollView>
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
        keyExtractor={(item) => item.id}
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
        refreshControl={
          <RefreshControl
            refreshing={query.isRefetching}
            onRefresh={() => void query.refetch()}
            tintColor={theme.colors.textTertiary}
            colors={[theme.colors.accent]}
            progressBackgroundColor={theme.colors.surfaceElevated}
          />
        }
        ListHeaderComponent={
          <View style={styles.header}>
            <Text variant="caption" tone="tertiary">
              The catalog is public — it works with no API key connected. Prices are the published
              list rates, before provider routing.
            </Text>

            {/* The one place the unit is stated (visual#44): the column
                header over the fixed-width price column, instead of the
                same "per 1M tokens" repeated under every price. */}
            {countLine !== null ? (
              <View style={styles.columnHeader}>
                <Text variant="overline" tone="tertiary" style={styles.columnHeaderModel}>
                  Model
                </Text>
                {/* Two stacked lines mirroring the rows' stacked In/Out pair;
                    the unit is stated once, on the first line. */}
                <View style={styles.columnHeaderPrice}>
                  <Text variant="overline" tone="tertiary" tabular>
                    In · Per 1M tokens
                  </Text>
                  <Text variant="overline" tone="tertiary" tabular>
                    Out
                  </Text>
                </View>
              </View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          countLine === null ? (
            query.data === undefined && (query.fetchStatus === 'paused' || !online) ? (
              <ErrorState
                compact
                error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                onRetry={() => void query.refetch()}
                busy={query.isFetching || query.fetchStatus === 'paused'}
              />
            ) : query.isError && query.error ? (
              <ErrorState
                compact
                error={query.error}
                onRetry={() => void query.refetch()}
                busy={query.isFetching || query.fetchStatus === 'paused'}
              />
            ) : (
              <CatalogSkeletonList />
            )
          ) : filtering ? (
            // The filter that produced this emptiness, named: `needle` is the
            // deferred value the list itself filtered with, so the heading and
            // the rows can never describe different searches.
            <EmptyState
              compact
              title={
                needle.length > 0 && freeOnly
                  ? `No free models match “${deferredSearch.trim()}”`
                  : needle.length > 0
                    ? `No models match “${deferredSearch.trim()}”`
                    : 'No free models in the catalog'
              }
              body={
                needle.length > 0 && freeOnly
                  ? 'Search checks the name, id, vendor, modalities and supported parameters. Turning Free only off or clearing search shows matches again.'
                  : needle.length > 0
                    ? 'Search checks the name, id, vendor, modalities and supported parameters — try fewer words, or a capability like “vision” or “tools”.'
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
          ) : (
            // No search, and nothing to filter. "No models match “”" with a
            // Clear search button offered a fix for a filter the user had not
            // applied, which reads as a search problem rather than an empty
            // answer from the route.
            <EmptyState
              compact
              title="The catalog came back empty"
              body="OpenRouter returned no models. That is the server's answer, not a filter — tap Try again or pull to refresh to ask again."
              action={
                <Button
                  label="Try again"
                  variant="secondary"
                  onPress={() => void query.refetch()}
                />
              }
            />
          )
        }
        ListFooterComponent={
          visible.length > 0 ? (
            <Text variant="caption" tone="tertiary" style={styles.footer}>
              {visible.length === totalCount
                ? `End of the catalog · ${formatInteger(totalCount)} ${modelNoun}`
                : `End of results · ${formatInteger(visible.length)} of ${formatInteger(totalCount)}`}
            </Text>
          ) : null
        }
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
  return (
    <SkeletonPulse accessibilityLabel="Loading the public catalog">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <View key={i} style={styles.skeletonRow}>
          <Skeleton width={LOGO_SIZE} height={LOGO_SIZE} radius={theme.radius.sm} />
          <View style={{ flex: 1, gap: Spacing.xs }}>
            <Skeleton width="70%" height={theme.type.body.lineHeight} />
            <Skeleton width="45%" height={theme.type.caption.lineHeight} />
          </View>
          <View style={styles.skeletonPrice}>
            <Skeleton width="100%" height={theme.type.callout.lineHeight} />
            <Skeleton width="70%" height={theme.type.callout.lineHeight} />
          </View>
        </View>
      ))}
    </SkeletonPulse>
  );
}

/* ------------------------------------------------------------------ row -- */

/**
 * One catalog row. Hand-built rather than `ListRow` for one reason: the price
 * column. `ListRow`'s value column is content-sized, so every row's figures
 * started at a different x and long prices squeezed the name — the primary
 * identifier — down to "Amazon: Nova Lit…". Here the name is the flex child
 * (two lines, never shrunk) and the price sits in a fixed-width,
 * right-aligned, tabular column, so the figures align down the list and the
 * name wraps instead of truncating. The accessibility label is composed the
 * same way `ListRow` composes it — one sentence naming the row.
 */
function ModelRow({
  model,
  icons,
  onPress,
}: {
  model: Model;
  icons: ProviderIconMap;
  onPress: (id: string) => void;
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
  const context = formatContextLength(model.context_length);
  const freeLabel = freePerToken ? (hasSurcharge ? 'Free per token' : 'Free') : null;
  const subtitle = [vendor, freeLabel, context === 'context unknown' ? null : context]
    .filter(Boolean)
    .join(' · ');
  // Spoken price, spelled out separately from the visual pair. A free-per-
  // token row carries "Free" / "Free per token" in its subtitle already, so
  // the spoken phrase stays empty there rather than repeating it.
  const spokenPrice = unknownPrice
    ? 'price not published'
    : incomplete
      ? input === null
        ? `input not priced, output ${formatPricePer1M(output)} per 1M tokens`
        : `input ${formatPricePer1M(input)}, output not priced, per 1M tokens`
      : freePerToken
        ? null
        : `input ${formatPricePer1M(input)}, output ${formatPricePer1M(output)}, per 1M tokens`;
  const valueTone = incomplete
    ? 'tertiary'
    : freePerToken
      ? 'success'
      : unknownPrice
        ? 'tertiary'
        : 'primary';
  return (
    <Pressable
      onPress={() => {
        void haptics.selection();
        onPress(model.id);
      }}
      accessibilityRole="button"
      accessibilityLabel={[displayName, subtitle, spokenPrice].filter(Boolean).join(', ')}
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
        <VendorLogo vendor={vendor} size={LOGO_SIZE} icons={icons} transitionMs={0} />
        <View style={styles.rowMain}>
          <Text variant="body" numberOfLines={2}>
            {displayName}
          </Text>
          <Text
            variant="caption"
            tone="tertiary"
            numberOfLines={2}
            style={{ marginTop: theme.spacing.xxs }}
          >
            {subtitle}
          </Text>
        </View>
        <View style={styles.priceColumn}>
          {unknownPrice ? (
            <Text variant="callout" tone="tertiary" tabular>
              Not priced
            </Text>
          ) : incomplete ? (
            <>
              <Text variant="callout" tone="tertiary" tabular>
                Incomplete price
              </Text>
              <Text variant="caption" tone="tertiary" tabular>
                {input === null ? 'input not priced' : 'output not priced'}
              </Text>
            </>
          ) : (
            <>
              <Text variant="callout" tone={valueTone} tabular>
                {`In ${formatPricePer1M(input)}`}
              </Text>
              <Text variant="callout" tone={valueTone} tabular>
                {`Out ${formatPricePer1M(output)}`}
              </Text>
            </>
          )}
        </View>
      </View>
    </Pressable>
  );
}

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

/** The shared pill surface for the sort radios and the free-only toggle. */
function pillStyle(theme: Theme, selected: boolean, pressed: boolean, focused?: boolean) {
  return [
    styles.sortPill,
    {
      borderRadius: theme.radius.pill,
      borderWidth: theme.hairline,
      borderColor: selected ? theme.colors.accent : theme.colors.border,
      backgroundColor: selected ? theme.colors.accentSubtle : theme.colors.surfaceSunken,
    },
    pressed ? { opacity: 0.7 } : null,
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
 * A non-wrapping horizontal scroll row of pills (inside the screen's controls
 * row, with Free-only pinned trailing outside the scroll) is the compact
 * control that actually fits at phone widths without orphaning a pill onto
 * a second pinned row.
 */
function SortControl({ value, onChange }: { value: SortKey; onChange: (key: SortKey) => void }) {
  const theme = useTheme();

  return (
    <View style={styles.sortRow} accessibilityRole="radiogroup" accessibilityLabel="Sort models">
      {SORT_OPTIONS.map((option) => {
        const selected = option.key === value;
        return (
          <Pressable
            key={option.key}
            onPress={() => {
              void haptics.selection();
              onChange(option.key);
            }}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            // The label is the option's *name* and the hint is its explanation.
            // Swapping them made all four pills announce as "the option's hint",
            // so a screen-reader user could not tell which sort was selected.
            accessibilityLabel={option.label}
            accessibilityHint={option.hint}
            style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) =>
              pillStyle(theme, selected, pressed, focused)
            }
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
 * the models priced at zero a free-tier reader is actually choosing between.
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
      accessibilityState={{ checked: active }}
      accessibilityLabel="Free only"
      accessibilityHint="Show only free-variant models, priced at zero"
      style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) =>
        pillStyle(theme, active, pressed, focused)
      }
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
  controlsRow: { flexDirection: 'row', gap: Spacing.sm, alignItems: 'center' },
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
  },
  // The header row already carries the `lg` gutter, so the offset to the
  // name column is just the tile plus the row gap — `TEXT_COLUMN_INSET`
  // includes the gutter and would overshoot by it here.
  columnHeaderModel: { marginStart: LOGO_SIZE + Spacing.md },
  sortScroll: { flexShrink: 1 },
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
  sortRow: { flexDirection: 'row', gap: Spacing.sm },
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
    alignItems: 'center',
    // A floor, never a frame (mirrors `ListRow`): at large Dynamic Type the
    // two-line name/subtitle grow the row instead of clipping inside it.
    minHeight: 56,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    gap: Spacing.md,
  },
  rowMain: { flex: 1, minWidth: 0 },
  priceColumn: {
    width: PRICE_COLUMN_WIDTH,
    alignItems: 'flex-end',
    flexShrink: 0,
    gap: Spacing.xxs,
  },
  // Logical insets: the separator aligns under the row text in both
  // writing directions.
  separator: { marginStart: TEXT_COLUMN_INSET, marginEnd: Spacing.lg },
});
