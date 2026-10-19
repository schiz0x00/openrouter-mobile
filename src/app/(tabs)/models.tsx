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
 */

import { useRouter } from 'expo-router';
import React, { useCallback, useDeferredValue, useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, TextInput, View } from 'react-native';

import { Icon } from '../../components/ui/Icon';
import { VendorLogo } from '../../components/VendorLogo';
import {
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  ListRow,
  Screen,
  SkeletonList,
  Text,
} from '../../components/ui';
import { useModels } from '../../hooks/queries';
import { useTabWarm } from '../../hooks/useTabWarm';
import type { Model } from '../../lib/api/schemas';
import { formatLastUpdated } from '../../lib/format/dates';
import { formatInteger, formatMoney, formatTokens } from '../../lib/format/numbers';
import { haptics, useTheme } from '../../theme/ThemeProvider';
import { Spacing } from '../../theme/tokens';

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

/** Unpriced models sort last under every ordering, never first. */
function priceSortKey(model: Model): number {
  return blendedPerMillion(model) ?? Number.POSITIVE_INFINITY;
}

function comparatorFor(sortKey: SortKey): (a: Model, b: Model) => number {
  switch (sortKey) {
    case 'name':
      return (a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id);
    case 'context':
      return (a, b) => (b.context_length || 0) - (a.context_length || 0);
    case 'price':
      // Compared without subtraction. `Infinity - Infinity` is `NaN`, and the
      // old `Number.isFinite(delta) ? delta : <name tiebreak>` branch therefore
      // sent *every* unpriced-vs-unpriced pair to the name comparison and left
      // unpriced-vs-priced pairs to a `NaN` fallback too — so the comment
      // "unpriced models sort last" described a behaviour the code did not
      // have. Direct comparison puts `Infinity` after any finite key.
      return (a, b) => {
        const la = priceSortKey(a);
        const lb = priceSortKey(b);
        if (la === lb) return (a.name ?? a.id).localeCompare(b.name ?? b.id);
        return la < lb ? -1 : 1;
      };
    case 'newest':
      return (a, b) => (b.created ?? 0) - (a.created ?? 0);
  }
}

/* --------------------------------------------------------------- screen -- */

export default function ModelsScreen() {
  const theme = useTheme();
  const router = useRouter();

  // The catalog is the largest read the app makes. Restored from disk at
  // launch when there is a stored copy; otherwise read once this tab is
  // warm, so it does not contend with the Overview's first requests.
  const query = useModels(useTabWarm());
  const models = query.data;

  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');

  // Keeps typing responsive on a 458-item filter; the list re-renders one
  // frame behind the keystroke, which is imperceptible and much cheaper than
  // re-filtering on every character.
  const deferredSearch = useDeferredValue(search);
  const needle = deferredSearch.trim().toLowerCase();

  const visible = useMemo(() => {
    const source = models ?? [];
    const matched = needle
      ? source.filter(
          (model) =>
            (model.name ?? '').toLowerCase().includes(needle) ||
            model.id.toLowerCase().includes(needle)
        )
      : // Copied, never sorted in place: this array is React Query's cache and
        // mutating it would both corrupt the cache and leave FlatList with an
        // unchanged `data` reference, so a sort change would not re-render.
        source.slice();
    return matched.sort(comparatorFor(sortKey));
  }, [models, needle, sortKey]);

  const openModel = useCallback(
    (id: string) => {
      router.push({ pathname: '/model/[id]', params: { id } });
    },
    [router]
  );

  const renderItem = useCallback(
    ({ item }: { item: Model }) => {
      const vendor = vendorOf(item.id);
      const free = isFreeVariant(item.id);
      const input = pricePerMillion(item.pricing?.prompt);
      const output = pricePerMillion(item.pricing?.completion);
      const unknownPrice = input === null && output === null;

      // Value + detail, not a single figure: "input $0.25 / output $0.60" is
      // what a comparison is actually made on, and the detail line names the
      // unit so the numbers are never ambiguous.
      const value = free
        ? 'Free'
        : unknownPrice
          ? 'Not priced'
          : `${formatMoney(input)} / ${formatMoney(output)}`;

      return (
        <ListRow
          title={item.name ?? item.id}
          subtitle={`${vendor} · ${free ? 'Free · ' : ''}${formatContextLength(item.context_length)}`}
          value={value}
          valueTone={free ? 'success' : unknownPrice ? 'tertiary' : 'primary'}
          detail="per 1M tokens"
          leading={<VendorLogo vendor={vendor} />}
          onPress={() => openModel(item.id)}
          navigates
          accessibilityHint="Opens pricing, capabilities and providers for this model"
        />
      );
    },
    [openModel]
  );

  const totalCount = models?.length ?? 0;
  const modelNoun = totalCount === 1 ? 'model' : 'models';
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
      : needle && totalCount > 0
        ? `${visible.length} of ${totalCount} ${modelNoun} match`
        : `${formatInteger(totalCount)} ${modelNoun} in the catalog`;

  return (
    <Screen scroll={false} testID="models-screen">
      <FlatList
        data={visible}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        initialNumToRender={14}
        maxToRenderPerBatch={16}
        windowSize={9}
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
            <View>
              <Text variant="title1">Models</Text>
              <Text variant="caption" tone="tertiary" style={styles.subtitle}>
                {countLine === null
                  ? query.isError
                    ? 'The catalog did not load'
                    : 'Loading the public catalog'
                  : `${countLine} · ${formatLastUpdated(query.dataUpdatedAt)}`}
              </Text>
            </View>

            <View
              style={[
                styles.searchBar,
                { backgroundColor: theme.colors.surfaceSunken, borderRadius: theme.radius.md },
              ]}
            >
              <Icon name="search" size={18} tone="tertiary" />
              <TextInput
                value={search}
                onChangeText={setSearch}
                placeholder="Search name or id"
                placeholderTextColor={theme.colors.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                accessibilityLabel="Search models by name or id"
                testID="models-search"
                style={[
                  styles.searchInput,
                  { color: theme.colors.text, fontSize: theme.type.body.fontSize },
                ]}
              />
              {search.length > 0 ? (
                <IconButton label="Clear search" size={36} onPress={() => setSearch('')}>
                  <Icon name="close" size={16} tone="tertiary" />
                </IconButton>
              ) : null}
            </View>

            <SortControl value={sortKey} onChange={setSortKey} />

            <Text variant="caption" tone="tertiary">
              The catalog is public — it works with no API key connected. Prices are the published
              list rates, before provider routing.
            </Text>
          </View>
        }
        ListEmptyComponent={
          countLine === null ? (
            query.isError && query.error ? (
              <ErrorState compact error={query.error} onRetry={() => void query.refetch()} />
            ) : (
              <View style={styles.stateBlock}>
                <SkeletonList rows={8} />
              </View>
            )
          ) : needle.length > 0 ? (
            // The filter that produced this emptiness, named: `needle` is the
            // deferred value the list itself filtered with, so the heading and
            // the rows can never describe different searches.
            <EmptyState
              compact
              title={`No models match “${deferredSearch.trim()}”`}
              body="Search matches the display name and the model id — try the vendor, for example “openai” or “meta”."
              action={
                <Button
                  label="Clear search"
                  variant="secondary"
                  onPress={() => {
                    setSearch('');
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

/* ------------------------------------------------------- sort control -- */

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
            style={({ pressed }) => [
              styles.sortPill,
              {
                borderRadius: theme.radius.pill,
                borderWidth: theme.hairline,
                borderColor: selected ? theme.colors.accent : theme.colors.border,
                backgroundColor: selected ? theme.colors.accentSubtle : theme.colors.surfaceSunken,
              },
              pressed ? { opacity: 0.7 } : null,
            ]}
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

const styles = StyleSheet.create({
  // The list sits outside `Screen`'s scroll container, so it carries the
  // gutter itself — from the same tokens, not a literal copy of them.
  listContent: { paddingBottom: Spacing.huge },
  header: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.md,
    gap: Spacing.md,
  },
  subtitle: { marginTop: 2 },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 12,
    paddingRight: 4,
    minHeight: 44,
  },
  searchInput: { flex: 1, minHeight: 44, paddingVertical: 0 },
  sortRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  sortPill: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 14 },
  sortPillSelected: { fontWeight: '700' },
  stateBlock: { paddingHorizontal: Spacing.lg, paddingVertical: Spacing.xxl },
  footer: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.sm,
    textAlign: 'center',
  },
});
