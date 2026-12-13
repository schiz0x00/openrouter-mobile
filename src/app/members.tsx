/**
 * Organization members.
 *
 * `GET /api/v1/organization/members` is a **Management-key-only** route, and
 * it is the only place in the entire OpenRouter API that returns another
 * person's email address. That makes this screen a little different from the
 * other account-admin screens, and the differences are deliberate:
 *
 *   - **Scope is stated, not assumed.** The list is the roster of the
 *     organization that owns the Management key the app is connected with.
 *     A personal account with no organization returns an empty array — or,
 *     on some responses, the API's not-visible error — and both are *normal*
 *     results here, not failures. They render the neutral personal-account
 *     empty state; the danger `ErrorState` is reserved for genuine load
 *     failures (network, 5xx) where retrying can help.
 *   - **The provenance is stated too.** These addresses come from the
 *     OpenRouter organization, not from anything this app collected, and
 *     membership is changed in OpenRouter. There is deliberately no invite and
 *     no remove control: the write surface for membership is workspace bulk
 *     member management, which this app does not implement, and a button that
 *     cannot do anything is worse than no button.
 *   - **Names are frequently absent.** `first_name` and `last_name` are both
 *     nullable and usually are, so a row falls back to the email's local part
 *     and finally to a neutral label. It is never blank, because a blank row
 *     in a roster reads as a rendering bug.
 *   - **Counts are honest about paging.** The route is offset/limit paged and
 *     reports `total_count`, which the hook threads through as `totalCount`.
 *     When the page held is short of that total the header says so and labels
 *     its counts as counts of those shown; when the route reports no total
 *     (`null`) the screen never asserts one.
 *
 * The roster is a virtualized `FlatList` under `Screen scroll={false}` (the
 * Models/Keys precedent): a large organization roster is hundreds of rows,
 * and mounting all of them in a `ScrollView` is mount-time jank on a low-end
 * phone. Role grouping is preserved by flattening the groups into list items
 * — a header item per role only when more than one role is present, so the
 * single-role roster stays one flat list with no heading over itself.
 */

import { Stack, useRouter } from 'expo-router';
import React, { useCallback, useDeferredValue, useMemo, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, View, type ListRenderItem } from 'react-native';

import { Icon } from '../components/ui/Icon';
import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
  Avatar,
  Button,
  EmptyState,
  ErrorState,
  isOfflinePending,
  ListRow,
  Notice,
  PartialNotice,
  Screen,
  SectionHeader,
  SkeletonList,
  Stat,
  Surface,
  Text,
  TextField,
} from '../components/ui';
import { ApiError, toApiError } from '../lib/api/errors';
import type { OrganizationMember } from '../lib/api/schemas';
import { formatInteger } from '../lib/format/numbers';
import { useOrganizationMembers } from '../hooks/queries';
import { fetchOrganizationMembers } from '../lib/api/openrouter';
import { useIsOnline } from '../hooks/useTabWarm';
import {
  useCan,
  useCredentialEpoch,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
  useIsConnected,
} from '../state/credential';
import { Spacing } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

/* --------------------------------------------------------------- helpers -- */

/** What a row calls itself when the API gave it no name at all. */
const UNNAMED = 'Member';
/** A member the API returned with no email address to show. */
const NO_EMAIL = 'Email not reported';
/** A member the API returned with no role on the record. */
const NO_ROLE = 'Role not reported';

/**
 * `first_name` and `last_name` are both nullable and are null more often than
 * not, in any combination. The chain below always ends in a real string — a
 * name, the email's local part, or a neutral label — because a list of blank
 * rows is indistinguishable from a failed render.
 *
 * Exported because a member is named in two places: on this roster, and in the
 * guardrail assignment picker, which draws from the same records. Two copies of
 * a fallback chain is how the same person comes to read as "Jane Doe" on one
 * screen and "jane.doe" on the other.
 */
export function memberName(member: OrganizationMember): string {
  const full = [member.first_name, member.last_name]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
  if (full) return full;

  const local = member.email?.split('@')[0]?.trim();
  return local ? local : UNNAMED;
}

function memberEmail(member: OrganizationMember): string {
  return member.email?.trim() || NO_EMAIL;
}

/**
 * The raw role string, cased for reading. An unrecognised role is shown
 * verbatim rather than mapped onto a known one: this app must not guess which
 * of OpenRouter's roles a member holds.
 */
function roleLabel(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

interface RoleGroup {
  /** Empty string for a member the API reported no role for. */
  key: string;
  label: string;
  members: OrganizationMember[];
}

/**
 * One group per role present, in the order the API listed the members.
 *
 * When every member carries the same role this returns a single group, which
 * the screen renders as one flat list — a heading repeated over a list that
 * is entirely that role is noise, and most personal organizations never have
 * more than one.
 *
 * Groups and rows both keep the order the API returned them in. The API is the
 * authority on this list; sorting it by a guess about what matters would be
 * the app inventing an ordering the data does not have.
 */
function groupByRole(members: OrganizationMember[]): RoleGroup[] {
  const groups: RoleGroup[] = [];
  for (const member of members) {
    const key = member.role?.trim() ?? '';
    const existing = groups.find((group) => group.key === key);
    if (existing) {
      existing.members.push(member);
    } else {
      groups.push({ key, label: key ? roleLabel(key) : NO_ROLE, members: [member] });
    }
  }
  return groups;
}

/* --------------------------------------------------------- flattened rows -- */

/**
 * One `FlatList` item: either a role header (present only in the multi-role
 * case) or a member row. Flattening the groups this way virtualizes the whole
 * roster — headers included — instead of mounting every row of every group.
 */
type RosterItem =
  | { type: 'header'; key: string; label: string; count: number }
  | { type: 'member'; key: string; member: OrganizationMember };

function buildRosterItems(groups: RoleGroup[], grouped: boolean): RosterItem[] {
  const items: RosterItem[] = [];
  for (const group of groups) {
    const groupKey = group.key || 'unreported';
    if (grouped) {
      items.push({
        type: 'header',
        key: `header-${groupKey}`,
        label: group.label,
        count: group.members.length,
      });
    }
    group.members.forEach((member, index) => {
      items.push({
        type: 'member',
        // The API id when there is one; group + position otherwise, so two
        // nameless, id-less rows can never collide on a key.
        key: member.id ?? `member-${groupKey}-${index}`,
        member,
      });
    });
  }
  return items;
}

/* ------------------------------------------------------------------ row -- */

function MemberRow({ member }: { member: OrganizationMember }) {
  const name = memberName(member);
  const role = member.role?.trim();

  return (
    <ListRow
      title={name}
      subtitle={memberEmail(member)}
      value={role ? roleLabel(role) : NO_ROLE}
      valueTone={role ? 'secondary' : 'tertiary'}
      leading={<Avatar label={name} />}
    />
  );
}

function ItemSeparator() {
  return <View style={styles.separator} />;
}

const renderRosterItem: ListRenderItem<RosterItem> = ({ item }) => {
  if (item.type === 'header') {
    return (
      <SectionHeader
        title={item.label}
        action={
          <Text variant="micro" tone="tertiary" tabular>
            {formatInteger(item.count)}
          </Text>
        }
      />
    );
  }
  return (
    <Surface level="base" bordered style={styles.rowCard}>
      <MemberRow member={item.member} />
    </Surface>
  );
};

/* --------------------------------------------------------------- screen -- */

export default function MembersScreen() {
  const epoch = useCredentialEpoch();
  const tier = useCredentialTier();
  // Epoch-keyed remount: a credential swap drops all screen-local
  // pagination state (`extraMembers`, `fetchedTotal`, `loadMoreExhausted`,
  // `loadMoreError`, `loadingMore`) instead of merging account A's page-2
  // rows into account B's roster. Manual refresh alone was the only reset,
  // so a swapped credential leaked the previous account's rows (the BYOK
  // precedent, items 21/55).
  return <MembersScreenInner key={`${epoch}:${tier ?? 'none'}`} />;
}

function MembersScreenInner() {
  const theme = useTheme();
  const router = useRouter();

  const connected = useIsConnected();
  const canReadMembers = useCan('organization.members');
  const tier = useCredentialTier();
  const query = useOrganizationMembers(tier, canReadMembers);
  const online = useIsOnline();
  const [search, setSearch] = useState('');

  const [extraMembers, setExtraMembers] = useState<OrganizationMember[]>([]);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const members = useMemo<OrganizationMember[]>(() => {
    const page = query.data ?? [];
    const keyOf = (m: OrganizationMember, i: number) =>
      m.id ?? `${m.email ?? ''}:${m.name ?? ''}:${i}`;
    const seen = new Set(page.map((m, i) => keyOf(m, i)));
    return [...page, ...extraMembers.filter((m, i) => !seen.has(keyOf(m, page.length + i)))];
  }, [query.data, extraMembers]);
  // The server-reported roster total, or `null` when the route did not report
  // one. `null` is not zero and not the page length: it means "no total was
  // reported", so no copy on this screen may assert a total from it.
  const totalCount: number | null =
    fetchedTotal !== null
      ? Math.max(fetchedTotal, query.totalCount ?? 0)
      : (query.totalCount ?? null);

  const deferredSearch = useDeferredValue(search);
  const needle = deferredSearch.trim().toLowerCase();
  // Parallel haystack by position (ids are nullable, so never keyed by id).
  const indexedMembers = useMemo(
    () =>
      members.map((member) => ({
        member,
        haystack: `${memberName(member).toLowerCase()}\n${member.email?.trim().toLowerCase() ?? ''}`,
      })),
    [members]
  );
  const visibleMembers = useMemo(
    () =>
      needle
        ? indexedMembers.filter((entry) => entry.haystack.includes(needle)).map((e) => e.member)
        : members,
    [indexedMembers, members, needle]
  );
  const groups = useMemo(() => groupByRole(visibleMembers), [visibleMembers]);
  const grouped = groups.length > 1;
  const rosterItems = useMemo(() => buildRosterItems(groups, grouped), [groups, grouped]);

  // "Three members, one of whom has no role on the record" is a different
  // fact from "three members, all the same role", so the unreported ones are
  // counted rather than dropped.
  const rolesReported = useMemo(
    () => members.filter((member) => Boolean(member.role?.trim())).length,
    [members]
  );
  const rolesMissing = members.length - rolesReported;

  /**
   * The personal-account case, in both of its shapes: a successful response
   * with no organization roster (empty array), and the API's not-visible
   * error kind for this route (`not_found` — "that resource … is not visible
   * to this key"). Neither is a failure: a Management key belonging to a
   * personal account has no organization to list. Both render the same
   * neutral empty state, with no danger icon, no danger title and no `alert`
   * role. Every other error — network, 5xx, parse — is a genuine load
   * failure and keeps the `ErrorState` with its retry.
   */
  const apiError = query.isError ? toApiError(query.error) : null;
  const isNotVisible = apiError?.kind === 'not_found';
  const isPersonalAccount = isNotVisible || (query.data !== undefined && members.length === 0);

  // The page held against the total the route reported. Derived from the
  // response itself rather than an assumed page size, which is the only
  // version of this that cannot be wrong (the guardrails shortfall pattern).
  const shortfall =
    totalCount !== null && totalCount > members.length ? totalCount - members.length : 0;
  const hasShortfall = shortfall > 0;

  const membersStatLabel = hasShortfall ? 'Members shown' : 'Members';
  const membersStatDetail =
    hasShortfall && totalCount !== null
      ? `of ${formatInteger(totalCount)} total`
      : 'In the response OpenRouter returned';
  const roleStatDetail = hasShortfall
    ? rolesReported === members.length
      ? 'Every member shown carries one'
      : `${formatInteger(rolesMissing)} with no role on the record · of those shown`
    : rolesReported === members.length
      ? 'Every member carries one'
      : `${formatInteger(rolesMissing)} with no role on the record`;

  const refreshMembers = useCallback(() => {
    setExtraMembers([]);
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
    setLoadMoreError(null);
    void query.refetch();
  }, [query]);

  const loadMoreMembers = useCallback(async () => {
    if (loadingMore) return;
    const epochAtCall = useCredentialStore.getState().epoch;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await fetchOrganizationMembers({ offset: members.length, limit: 100 });
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const known = new Set(members.map((m) => m.id ?? `${m.email ?? ''}:${m.name ?? ''}`));
      const fresh = page.data.filter((m) => !known.has(m.id ?? `${m.email ?? ''}:${m.name ?? ''}`));
      if (fresh.length === 0) setLoadMoreExhausted(true);
      else setExtraMembers((current) => [...current, ...fresh]);
    } catch (error) {
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      setLoadMoreError(toApiError(error));
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, members]);

  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  if (!connected && credentialPending) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={{ title: 'Members' }} />
        <SkeletonList rows={6} />
      </Screen>
    );
  }
  if (!connected) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={{ title: 'Members' }} />
        <EmptyState
          title={credentialStatus === 'invalid' ? 'That key was rejected' : 'No account connected'}
          body={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to see members.'
              : 'Connect an OpenRouter Management key to see the members of the organization it belongs to.'
          }
          action={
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

  if (!canReadMembers) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={{ title: 'Members' }} />
        <ManagementGate capability="organization.members" />
      </Screen>
    );
  }

  // The intro earns its place only while there is a roster (or one loading)
  // to introduce. Over the personal-account empty state it would merely
  // repeat that state in other words, and over an error it would sit above a
  // failure it cannot explain.
  const showIntro = query.isPending || members.length > 0;
  const showHeaderStats = members.length > 0;

  const listHeader = (
    <View style={styles.header}>
      {showIntro ? (
        <Text variant="callout" tone="secondary">
          The organization that owns this Management key. A personal account has no members — an
          empty list is normal.
        </Text>
      ) : null}

      {showHeaderStats ? (
        <View style={styles.headerGroup}>
          <Surface level="base" padding={theme.spacing.lg}>
            <View style={styles.statRow}>
              <Stat
                label={membersStatLabel}
                value={formatInteger(members.length)}
                detail={membersStatDetail}
                style={styles.statCell}
              />
              <Stat
                label="With a role"
                value={formatInteger(rolesReported)}
                detail={roleStatDetail}
                style={styles.statCell}
              />
            </View>

            <View style={{ marginTop: theme.spacing.lg }}>
              <FreshnessNote
                timestamp={query.dataUpdatedAt || null}
                suffix=""
                error={apiError && members.length > 0 ? apiError : null}
              />
            </View>
          </Surface>

          {hasShortfall && totalCount !== null ? (
            <Notice
              tone="info"
              title={`Showing ${formatInteger(members.length)} of ${formatInteger(totalCount)} members`}
              body={`OpenRouter pages this roster and this screen reads one page per refresh, so ${formatInteger(shortfall)} ${shortfall === 1 ? 'member is' : 'members are'} not listed here. The counts above are of those shown.`}
            />
          ) : null}

          <TextField
            variant="search"
            accessibilityLabel="Search members by name or email"
            value={search}
            onChangeText={setSearch}
            placeholder="Search by name or email"
            returnKeyType="search"
            onClear={() => setSearch('')}
            clearAccessibilityLabel="Clear search"
            testID="members-search"
          />
        </View>
      ) : null}
    </View>
  );

  const listEmpty = isOfflinePending(query.isPending, query.fetchStatus, online) ? (
    <ErrorState
      error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
      onRetry={refreshMembers}
      busy={query.isFetching}
    />
  ) : query.isPending ? (
    <SkeletonList rows={6} />
  ) : apiError && !isNotVisible && query.data === undefined ? (
    <ErrorState error={apiError} onRetry={refreshMembers} busy={query.isFetching} />
  ) : isPersonalAccount ? (
    <View style={{ gap: theme.spacing.md }}>
      {query.data !== undefined && apiError && !isNotVisible ? (
        <PartialNotice failedCount={1} noun="refresh" onRetry={refreshMembers} />
      ) : null}
      <EmptyState
        title="Personal account"
        body="This account has no organization members. Nothing is broken."
        action={<Button label="Check again" variant="secondary" onPress={refreshMembers} />}
      />
    </View>
  ) : needle && visibleMembers.length === 0 ? (
    <EmptyState
      compact
      title={`No members match “${deferredSearch.trim()}”`}
      body="Search checks the name each member is listed under and their email address."
      action={<Button label="Clear search" variant="secondary" onPress={() => setSearch('')} />}
    />
  ) : null;

  return (
    <Screen
      scroll={false}
      testID="members-screen"
      onRefresh={refreshMembers}
      refreshing={query.isRefetching}
    >
      <Stack.Screen options={{ title: 'Members' }} />
      <FlatList
        testID="members-list"
        style={styles.flex}
        data={rosterItems}
        keyExtractor={(item) => item.key}
        renderItem={renderRosterItem}
        ItemSeparatorComponent={ItemSeparator}
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={5}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={query.isRefetching}
            onRefresh={refreshMembers}
            // `textTertiary`, never the accent: a brand-bright spinner on a
            // refresh the user already triggered reads as an error state.
            tintColor={theme.colors.textTertiary}
            colors={[theme.colors.accent]}
            progressBackgroundColor={theme.colors.surfaceElevated}
          />
        }
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        ListFooterComponent={
          members.length > 0 ? (
            <View style={[styles.footer, { gap: theme.spacing.sm }]}>
              {hasShortfall ? (
                <View style={{ gap: theme.spacing.sm }}>
                  {loadMoreError ? (
                    <ErrorState
                      error={loadMoreError}
                      compact
                      onRetry={() => void loadMoreMembers()}
                    />
                  ) : null}
                  {!loadMoreExhausted ? (
                    <Button
                      label="Load more members"
                      variant="secondary"
                      block
                      loading={loadingMore}
                      disabled={loadingMore}
                      onPress={() => void loadMoreMembers()}
                      accessibilityHint="Fetches the next page of members from OpenRouter"
                    />
                  ) : (
                    <Text variant="caption" tone="tertiary">
                      OpenRouter returned no further members.
                    </Text>
                  )}
                </View>
              ) : null}
              <PrivacyNote />
            </View>
          ) : null
        }
      />
    </Screen>
  );
}

/* ---------------------------------------------------------- privacy note -- */

/**
 * The privacy note is a real part of this screen, not fine print: it is the
 * only place in the app that shows a list of other people's email addresses,
 * and the user is entitled to know where they came from and that the app did
 * not gather them. Kept to two sentences so the provenance is stated without
 * the note becoming a second screen of prose under the roster.
 */
function PrivacyNote() {
  const theme = useTheme();
  return (
    <Surface level="sunken" padding={theme.spacing.lg} style={{ gap: theme.spacing.xs }}>
      <View style={styles.noteHeader}>
        <Icon name="lock" size={15} color={theme.colors.textTertiary} />
        <Text variant="overline" tone="tertiary">
          Where these addresses come from
        </Text>
      </View>
      <Text variant="caption" tone="secondary">
        From your OpenRouter organization, read directly — not collected or stored by this app. Add
        or remove members in OpenRouter.
      </Text>
    </Surface>
  );
}

/* ---------------------------------------------------------------- styles -- */

const styles = StyleSheet.create({
  flex: { flex: 1 },
  // The 640 cap mirrors `Screen`'s scroll-content cap (and the workspaces
  // list): pixel-identical at phone widths, centred and readable on
  // tablet/web, where `scroll={false}` would otherwise stretch the roster
  // edge to edge.
  listContent: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.huge,
  },
  header: { paddingTop: Spacing.sm, paddingBottom: Spacing.md, gap: Spacing.md },
  headerGroup: { gap: Spacing.md },
  footer: { paddingTop: Spacing.lg },
  separator: { height: Spacing.sm },
  rowCard: { overflow: 'hidden' },
  statRow: { flexDirection: 'row', gap: Spacing.md },
  // Two stats on a 320pt phone would otherwise collide; each takes half the
  // width and the `Stat` on the right shrinks its own value to fit.
  statCell: { flex: 1, minWidth: 0 },
  noteHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
});
