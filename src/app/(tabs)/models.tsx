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

import { useRouter } from 'expo-router';
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from 'react-native';

import { Icon } from '../../components/ui/Icon';
import { VendorLogo } from '../../components/VendorLogo';
import {
  Button,
  EmptyState,
  ErrorState,
  Screen,
  ScreenTitle,
  SkeletonList,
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
import {
  formatInteger,
  formatMoney,
  formatPricePer1M,
  formatTokens,
} from '../../lib/format/numbers';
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
 * The fixed width of the right-aligned price column (three `huge` steps).
 * Fixed — rather than content-sized — so the in/out figures line up in one
 * tabular column down the catalog, and so the name column takes whatever
 * space remains and wraps to two lines instead of the price pushing it out.
 * The widest trimmed pair the catalog carries (`$0.6375 / $1.99`) fits inside
 * it at callout size; a longer rate would ellipsise rather than steal the
 * name's room, which is the right sacrifice order at phone widths.
 */
const PRICE_COLUMN_WIDTH = Spacing.huge * 3;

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
 * Per-million-token price from a per-token USD decimal.
 *
 * `-1` is OpenRouter's "not priced" sentinel and the schema normalises it to
 * `null`; `null` therefore means *unknown*, and callers must render it as such
 * rather than as zero. A returned `0` is a real price — a genuinely free
 * model — and is kept distinct from `null` all the way to the UI.
 */
export function pricePerMillion(perToken: number | null | undefined): number | null {
  if (perToken === null || perToken === undefined || !Number.isFinite(perToken)) return null;
  return perToken * 1_000_000;
}

/** A per-million-token amount as money, or the honest "Not priced". */
export function formatPerMillion(perToken: number | null | undefined): string {
  const amount = pricePerMillion(perToken);
  if (amount === null) return 'Not priced';
  return formatMoney(amount);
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
  return input + output;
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
    model.name ?? '',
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
  const query = useModels(useTabWarm(10_000));
  const online = useIsOnline();
  const models = query.data;

  // One provider-icon map for the whole list (performance#6): hoisted to the
  // screen and handed to every row, so a hundred mounted logos share one
  // query observer and one map build instead of each subscribing — and each
  // rebuilding the same map on the same tick — for themselves.
  const icons = useProviderIcons();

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

  // The per-model haystack index, built once per catalog answer — never per
  // keystroke. Keyed by id; ids are the catalog's keys everywhere else too.
  const searchIndex = useMemo(() => {
    const index = new Map<string, string>();
    for (const model of models ?? []) index.set(model.id, searchHaystack(model));
    return index;
  }, [models]);

  // Pre-sorted catalog orders, built once per catalog answer — never per
  // keystroke. Each row is decorated once with its blended price (unpriced
  // sorts last via Infinity), and each sort order is computed lazily on
  // first selection and cached, so catalog load pays no sorts the user never
  // asked for. The name comparator keeps exact `localeCompare` collation.
  const catalog = useMemo(() => {
    const decorated = (models ?? []).map((model) => ({
      model,
      price: blendedPerMillion(model) ?? Number.POSITIVE_INFINITY,
    }));
    const cache = new Map<SortKey, Model[]>();
    const nameOf = (m: Model) => m.name ?? m.id;
    const sortedFor = (key: SortKey): Model[] => {
      const hit = cache.get(key);
      if (hit) return hit;
      const sorted = [...decorated]
        .sort((a, b) => {
          switch (key) {
            case 'name':
              return nameOf(a.model).localeCompare(nameOf(b.model));
            case 'context':
              return (b.model.context_length || 0) - (a.model.context_length || 0);
            case 'price': {
              if (a.price === b.price) return nameOf(a.model).localeCompare(nameOf(b.model));
              return a.price < b.price ? -1 : 1;
            }
            case 'newest':
              return (b.model.created ?? 0) - (a.model.created ?? 0);
          }
        })
        .map((d) => d.model);
      cache.set(key, sorted);
      return sorted;
    };
    return { sortedFor };
  }, [models]);

  // Filtering preserves order, so the visible list is a pure filter over the
  // pre-sorted array — no sort on any keystroke.
  const visible = useMemo(() => {
    const tokens = needle ? needle.split(' ') : [];
    const sorted = catalog.sortedFor(sortKey);
    return sorted.filter((model) => {
      if (freeOnly && !isFreeVariant(model.id)) return false;
      if (tokens.length === 0) return true;
      const haystack = searchIndex.get(model.id) ?? '';
      return tokens.every((token) => haystack.includes(token));
    });
  }, [catalog, needle, searchIndex, sortKey, freeOnly]);

  const openModel = useCallback(
    (id: string) => {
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

  const clearSearch = useCallback(() => {
    setSearch('');
    scrollToTop();
  }, [scrollToTop]);

  const clearFilters = useCallback(() => {
    setSearch('');
    setFreeOnly(false);
    scrollToTop();
  }, [scrollToTop]);

  const renderItem = useCallback(
    ({ item }: { item: Model }) => <ModelRow model={item} icons={icons} onPress={openModel} />,
    [icons, openModel]
  );

  const totalCount = models?.length ?? 0;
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
        ? `${visible.length} of ${totalCount} ${modelNoun} match`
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
        ) : null}
        <TextField
          variant="search"
          accessibilityLabel="Search models by name, id, vendor, modality or supported parameter"
          value={search}
          onChangeText={setSearch}
          onClear={clearSearch}
          clearAccessibilityLabel="Clear search"
          onSubmitEditing={scrollToTop}
          placeholder="Search name, vendor or capability"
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
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        ItemSeparatorComponent={ModelSeparator}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={7}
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
            <View style={styles.columnHeader}>
              <Text variant="overline" tone="tertiary">
                Model
              </Text>
              <View style={styles.columnHeaderPrice}>
                <Text variant="overline" tone="tertiary" tabular>
                  In / Out · Per 1M tokens
                </Text>
              </View>
            </View>
          </View>
        }
        ListEmptyComponent={
          countLine === null ? (
            query.data === undefined && (query.fetchStatus === 'paused' || !online) ? (
              <ErrorState
                compact
                error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                onRetry={() => void query.refetch()}
                busy={query.isFetching}
              />
            ) : query.isError && query.error ? (
              <ErrorState
                compact
                error={query.error}
                onRetry={() => void query.refetch()}
                busy={query.isFetching}
              />
            ) : (
              <View style={styles.stateBlock}>
                <SkeletonList rows={8} />
              </View>
            )
          ) : filtering ? (
            // The filter that produced this emptiness, named: `needle` is the
            // deferred value the list itself filtered with, so the heading and
            // the rows can never describe different searches.
            <EmptyState
              compact
              title={
                needle.length > 0
                  ? `No models match “${deferredSearch.trim()}”`
                  : 'No free models in the catalog'
              }
              body={
                needle.length > 0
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
              body="OpenRouter answered GET /api/v1/models with no rows. That is the server's answer, not a filter — reopening the tab or pulling to refresh asks it again."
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
                : `End of results · ${visible.length} of ${formatInteger(totalCount)}`}
            </Text>
          ) : null
        }
      />
    </Screen>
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
  const vendor = vendorOf(model.id);
  const free = isFreeVariant(model.id);
  const input = pricePerMillion(model.pricing?.prompt);
  const output = pricePerMillion(model.pricing?.completion);
  const unknownPrice = input === null && output === null;

  const context = formatContextLength(model.context_length);
  // "context unknown" is a dead end under a vendor name the reader is scanning
  // for (visual#44): those rows degrade to the vendor alone rather than
  // spending the subtitle on a non-answer. A known window still earns its
  // place beside the vendor.
  const subtitle = [vendor, free ? 'Free' : null, context === 'context unknown' ? null : context]
    .filter(Boolean)
    .join(' · ');

  // Value + both sides, not a single figure: "input $0.25 / output $0.60" is
  // what a comparison is actually made on. Rates go through
  // `formatPricePer1M` (visual#45) — the digits the rate actually carries,
  // trailing zeros trimmed — and the unit is stated once, in the column
  // header, not under every price.
  const value = free
    ? 'Free'
    : unknownPrice
      ? 'Not priced'
      : `${formatPricePer1M(input)} / ${formatPricePer1M(output)}`;
  const valueTone = free ? 'success' : unknownPrice ? 'tertiary' : 'primary';

  return (
    <Pressable
      onPress={() => {
        void haptics.selection();
        onPress(model.id);
      }}
      accessibilityRole="button"
      accessibilityLabel={[model.name ?? model.id, subtitle, value].filter(Boolean).join(', ')}
      accessibilityHint="Opens pricing, capabilities and providers for this model"
      style={({ pressed, hovered }) => [
        pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
      ]}
    >
      <View style={styles.row}>
        <VendorLogo vendor={vendor} size={LOGO_SIZE} icons={icons} />
        <View style={styles.rowMain}>
          <Text variant="body" numberOfLines={2}>
            {model.name ?? model.id}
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
          <Text variant="callout" tone={valueTone} tabular numberOfLines={1}>
            {value}
          </Text>
        </View>
        <Icon name="chevron" size={16} tone="tertiary" />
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
 * A wrapping row of pills is the compact control that actually fits.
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
  // Aligns the header's price label over the rows' fixed price column: the
  // column's own width, pulled back over the chevron slot and its gap (the
  // chevron is one `lg` step wide) so the two right edges coincide.
  columnHeaderPrice: {
    width: PRICE_COLUMN_WIDTH,
    alignItems: 'flex-end',
    // Logical, not physical: in RTL the price column sits at the inline-end
    // edge, so the pull-back must follow the writing direction.
    marginEnd: Spacing.lg + Spacing.md,
  },
  sortRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  sortPill: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 14 },
  sortPillSelected: { fontWeight: '700' },
  stateBlock: { paddingHorizontal: Spacing.lg, paddingVertical: Spacing.xxl },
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
  priceColumn: { width: PRICE_COLUMN_WIDTH, alignItems: 'flex-end', flexShrink: 0 },
  // Logical insets: the separator aligns under the row text in both
  // writing directions.
  separator: { marginStart: TEXT_COLUMN_INSET, marginEnd: Spacing.lg },
});
