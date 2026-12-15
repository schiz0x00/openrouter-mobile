/**
 * Organization members — a Management-key-only route, and the only API route
 * returning other people's email addresses. Provenance is stated on screen
 * and there is no invite/remove control (membership is managed in
 * OpenRouter); the roster is read-only here.
 *
 * An empty roster (or the API's not-visible error) is the normal
 * personal-account case and renders a neutral empty state; an empty page
 * with a positive reported total is a shortfall instead. Counts never assert
 * a total the route did not report: with no total they are qualified to
 * those loaded and Load more stays offered until an empty page proves the end.
 *
 * Search is pinned above the virtualized FlatList; stats follow the filter
 * while a search is applied. Role groups are flattened into list items,
 * with a header only when more than one role is present.
 */

import { useQueryClient } from '@tanstack/react-query';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import React, {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  Dimensions,
  findNodeHandle,
  FlatList,
  Platform,
  RefreshControl,
  StyleSheet,
  View,
  type ListRenderItem,
  type TextInput,
} from 'react-native';

import { Icon } from '../components/ui/Icon';
import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
  Avatar,
  Button,
  EmptyState,
  ErrorState,
  announce,
  isOfflinePending,
  ListRow,
  NoKeyState,
  Notice,
  PartialNotice,
  Screen,
  SectionHeader,
  Skeleton,
  SkeletonPulse,
  Stat,
  Surface,
  Text,
  TextField,
  useScaledLineHeight,
  useScreenInsets,
  useScreenRefreshDisabled,
} from '../components/ui';
import { NO_KEY_HEADLINES } from '../components/ui/States';
import { useDisplayFontScale } from '../components/ui/useDisplayFontScale';
import { ApiError, retryAfterRemainingMs, toApiError } from '../lib/api/errors';
import type { OrganizationMember } from '../lib/api/schemas';
import { formatInteger } from '../lib/format/numbers';
import { formatLastUpdated } from '../lib/format/dates';
import { credentialWriteGuard, settleOrPaused, useOrganizationMembers } from '../hooks/queries';
import { queryKeys } from '../hooks/queryKeys';
import { fetchOrganizationMembers } from '../lib/api/openrouter';
import { currentWipeGeneration, isWipeGenerationCurrent } from '../lib/storage/clearAll';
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
const OFFLINE_REFRESH_PHRASE =
  "You're offline — showing the last member list we loaded. It may be out of date.";
const FAILED_REFRESH_PHRASE = "Couldn't refresh the member list";

/** Singular for exactly one, otherwise the plural form. */
function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

/** Pause after the last keystroke before the result count is announced. */
const ANNOUNCE_DEBOUNCE_MS = 500;

/**
 * Caption glyph-width estimate for the match line: 0.62em overestimates on
 * purpose (digits/commas average wider than lowercase prose), so the reserved
 * slot errs toward two lines rather than re-flowing when the line wraps.
 */
const MATCH_LINE_CHAR_WIDTH_FACTOR = 0.62;
/** The pinned search block's 640dp content cap (`styles.pinned`). */
const PINNED_MAX_WIDTH = 640;

/**
 * Window width only: height-only changes (keyboard frames under
 * adjustResize) must not re-render the screen. Updates state solely when
 * the width itself changes. Exported for the resize pin in the suite.
 */
export function useMembersWindowWidth(): number {
  const [width, setWidth] = useState<number>(() => {
    const initial = Dimensions.get('window').width;
    return Number.isFinite(initial) && initial > 0 ? initial : 0;
  });
  useEffect(() => {
    const subscription = Dimensions.addEventListener('change', ({ window }) => {
      const next = window.width;
      if (!Number.isFinite(next)) return;
      setWidth((prev) => (Object.is(prev, next) ? prev : next));
    });
    return () => subscription.remove();
  }, []);
  return width;
}

/**
 * Lines the reserved match slot must hold for the longest match line at this
 * fontScale/width: 1 if it fits the pinned block, else 2. Unknown or
 * non-positive dimensions reserve 2 (the safe direction).
 */
export function reservedMatchCountLines(
  longestMatchLine: string,
  fontScale: number,
  windowWidth: number,
  captionFontSize: number
): 1 | 2 {
  if (
    !Number.isFinite(fontScale) ||
    fontScale <= 0 ||
    !Number.isFinite(windowWidth) ||
    windowWidth <= 0 ||
    !Number.isFinite(captionFontSize) ||
    captionFontSize <= 0
  ) {
    return 2;
  }
  const availableWidth = Math.min(windowWidth, PINNED_MAX_WIDTH) - Spacing.lg * 2;
  if (availableWidth <= 0) return 2;
  const estimatedWidth =
    longestMatchLine.length * captionFontSize * fontScale * MATCH_LINE_CHAR_WIDTH_FACTOR;
  return estimatedWidth <= availableWidth ? 1 : 2;
}

const MEMBERS_SCREEN_OPTIONS = { title: 'Members' } as const;

/**
 * Display name: joined first/last name, else the email local part, else a
 * neutral label — never blank. Shared with the guardrail picker so the same
 * person reads consistently. Results are memoized per member object (parsed
 * members are immutable and structurally shared across refetches).
 */
const memberNameCache = new WeakMap<OrganizationMember, string>();
const memberIdentityCache = new WeakMap<OrganizationMember, string>();

export function memberName(member: OrganizationMember): string {
  const cached = memberNameCache.get(member);
  if (cached !== undefined) return cached;
  const full = [member.first_name, member.last_name]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
  let computed: string;
  if (full) {
    computed = full;
  } else {
    const local = member.email?.split('@')[0]?.trim();
    computed = local ? local : UNNAMED;
  }
  memberNameCache.set(member, computed);
  return computed;
}

/**
 * Trimmed id, or undefined when absent/blank. Blank ids take the id-less
 * occurrence path instead of colliding on one empty key.
 */
function trimmedMemberId(member: OrganizationMember): string | undefined {
  const id = member.id?.trim();
  return id ? id : undefined;
}

function memberEmail(member: OrganizationMember): string {
  return member.email?.trim() || NO_EMAIL;
}

/** Role cased for reading; unknown roles are shown verbatim, never guessed. */
function roleLabel(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

/* ------------------------------------------------------- member identity -- */

/**
 * Identity across pages: the API id when present, else `name:email:role`
 * (role included so same name+email in different roles stay distinct).
 * Exact duplicates share an identity; callers count occurrences and use the
 * counter only for React-key uniqueness.
 */
export function memberIdentityKey(member: OrganizationMember): string {
  const cached = memberIdentityCache.get(member);
  if (cached !== undefined) return cached;
  const id = trimmedMemberId(member);
  let computed: string;
  if (id) {
    computed = `id:${id}`;
  } else {
    const email = member.email?.trim().toLowerCase() ?? '';
    const role = member.role?.trim().toLowerCase() ?? '';
    computed = `${memberName(member).toLowerCase()}:${email}:${role}`;
  }
  memberIdentityCache.set(member, computed);
  return computed;
}

function countIdentities(members: OrganizationMember[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const member of members) {
    const key = memberIdentityKey(member);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Page 1 plus load-more extras, deduped across the join: ids dedupe
 * outright (including within page 1); id-less rows dedupe by occurrence
 * against page 1's count for that identity.
 */
export function mergeMemberPages(
  page: OrganizationMember[],
  extras: OrganizationMember[]
): OrganizationMember[] {
  const seenIds = new Set<string>();
  const pageCounts = new Map<string, number>();
  const rows: OrganizationMember[] = [];
  for (const member of page) {
    const id = trimmedMemberId(member);
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    const key = memberIdentityKey(member);
    pageCounts.set(key, (pageCounts.get(key) ?? 0) + 1);
    rows.push(member);
  }

  const extraCounts = new Map<string, number>();
  for (const member of extras) {
    const id = trimmedMemberId(member);
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    const key = memberIdentityKey(member);
    const occurrence = extraCounts.get(key) ?? 0;
    extraCounts.set(key, occurrence + 1);
    if (occurrence < (pageCounts.get(key) ?? 0)) continue;
    rows.push(member);
  }
  return rows;
}

/**
 * Incoming rows not already held, by the same identity + occurrence rule.
 */
export function freshMembersAfter(
  known: OrganizationMember[],
  incoming: OrganizationMember[]
): OrganizationMember[] {
  const knownCounts = countIdentities(known);
  const seenIds = new Set(
    known.flatMap((member) => {
      const id = trimmedMemberId(member);
      return id ? [id] : [];
    })
  );
  const incomingCounts = new Map<string, number>();
  return incoming.filter((member) => {
    const id = trimmedMemberId(member);
    if (id) {
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    }
    const key = memberIdentityKey(member);
    const occurrence = incomingCounts.get(key) ?? 0;
    incomingCounts.set(key, occurrence + 1);
    return occurrence >= (knownCounts.get(key) ?? 0);
  });
}

/* -------------------------------------------------------------- grouping -- */

interface RoleGroup {
  /** Empty string for a member the API reported no role for. */
  key: string;
  label: string;
  members: OrganizationMember[];
}

/**
 * One group per role present, in API order (groups and rows alike). A single
 * group renders as one flat list with no heading over itself.
 */
function groupByRole(members: OrganizationMember[]): RoleGroup[] {
  const groups: RoleGroup[] = [];
  for (const member of members) {
    // Normalized like memberIdentityKey's role, so 'admin'/'Admin' group together.
    const key = member.role?.trim().toLowerCase() ?? '';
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
 * One FlatList item: a role header (multi-role only) or a member row.
 * Flattening virtualizes headers with the rows.
 */
type RosterItem =
  | { type: 'header'; key: string; label: string; count: number }
  | { type: 'member'; key: string; member: OrganizationMember; grouped: boolean };

function buildRosterItems(groups: RoleGroup[], grouped: boolean): RosterItem[] {
  const items: RosterItem[] = [];
  // Occurrence counter: unique keys for id-less duplicates (merge already
  // decided which rows render; the counter distinguishes nothing).
  const occurrences = new Map<string, number>();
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
    for (const member of group.members) {
      const identity = memberIdentityKey(member);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      // Namespaced keys: ids are arbitrary strings and must not collide
      // with `header-…` keys or identity keys in the shared FlatList space.
      // Blank ids take the occurrence path (see trimmedMemberId).
      const memberId = trimmedMemberId(member);
      items.push({
        type: 'member',
        key: memberId ? `member-id:${memberId}` : `member-identity:${identity}#${occurrence}`,
        member,
        grouped,
      });
    }
  }
  return items;
}

/* ------------------------------------------------------------------ row -- */

const MemberRow = memo(function MemberRow({
  member,
  grouped,
}: {
  member: OrganizationMember;
  /** Multi-role roster: the adjacent `SectionHeader` already states the role. */
  grouped: boolean;
}) {
  const theme = useTheme();
  const name = memberName(member);
  const role = member.role?.trim().toLowerCase();
  const email = memberEmail(member);
  const roleText = role ? roleLabel(role) : NO_ROLE;

  return (
    <ListRow
      title={name}
      subtitle={email}
      // Grouped: the adjacent header states the role, so suppress it here.
      // Ungrouped: demote it to the caption detail slot (shrink-wrapped).
      detail={grouped ? undefined : roleText}
      // One composed stop per row (without a label every text is its own stop).
      accessibilityLabel={grouped ? `${name}, ${email}` : `${name}, ${email}, ${roleText}`}
      leading={
        <Avatar
          label={name}
          style={{ borderWidth: theme.hairline, borderColor: theme.colors.borderStrong }}
        />
      }
    />
  );
});

function ItemSeparator() {
  return <View style={styles.separator} />;
}

// Module-level/identity-stable so list cells can bail out per keystroke.
const rosterKeyExtractor = (item: RosterItem) => item.key;

const renderRosterItem: ListRenderItem<RosterItem> = ({ item }) => {
  if (item.type === 'header') {
    return (
      <SectionHeader
        title={item.label}
        // Count as scope token, spoken with its noun ("Admin, 2 members").
        scope={formatInteger(item.count)}
        spokenScope={`${formatInteger(item.count)} ${plural(item.count, 'member')}`}
        // 8 separator + 12 top = 20 above vs 16 below: header attaches to
        // the group that follows it.
        style={styles.roleHeader}
      />
    );
  }
  return (
    <Surface level="base" bordered style={styles.rowCard}>
      <MemberRow member={item.member} grouped={item.grouped} />
    </Surface>
  );
};

/* -------------------------------------------------------------- skeleton -- */

/**
 * Loading roster in the loaded shape: bordered cards with avatar + two text
 * lines and no trailing block, so rows do not change shape when data lands.
 */
function MembersSkeleton({ rows = 6 }: { rows?: number }) {
  const theme = useTheme();
  const bodyLineHeight = useScaledLineHeight(theme.type.body.lineHeight);
  const captionLineHeight = useScaledLineHeight(theme.type.caption.lineHeight);
  return (
    <View testID="members-skeleton">
      <SkeletonPulse style={{ gap: theme.spacing.sm }}>
        {Array.from({ length: rows }).map((_, index) => (
          <Surface key={index} level="base" bordered style={styles.rowCard}>
            <View
              style={[
                styles.skeletonRow,
                {
                  paddingVertical: theme.spacing.md,
                  paddingHorizontal: theme.spacing.lg,
                  gap: theme.spacing.md,
                },
              ]}
            >
              <Skeleton width={36} height={36} radius={theme.radius.sm} />
              <View style={styles.skeletonText}>
                <Skeleton width="55%" height={bodyLineHeight} />
                <Skeleton
                  width="35%"
                  height={captionLineHeight}
                  style={{ marginTop: theme.spacing.xxs }}
                />
              </View>
            </View>
          </Surface>
        ))}
      </SkeletonPulse>
    </View>
  );
}

/* ------------------------------------------- refresh control (in-Screen) -- */

/**
 * Pull-to-refresh as a Screen descendant (the screen itself sits outside
 * Screen's refresh-disabled context). Gates the native control with the
 * same Retry-After wait Screen's web pill honours.
 */
const MembersRefreshControl = memo(function MembersRefreshControl({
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
  return (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={onRefresh}
      enabled={!refreshDisabled}
      tintColor={theme.colors.textTertiary}
      colors={[theme.colors.accent]}
      progressBackgroundColor={theme.colors.surfaceElevated}
    >
      {children}
    </RefreshControl>
  );
});

/**
 * Checking + retained-error leaf: subscribes to `isRevalidating` itself so
 * probe flips do not re-render the whole screen. Only mounted in that branch.
 */
function CredentialCheckingError() {
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  if (!credentialError) return null;
  return (
    <ErrorState
      error={credentialError}
      onRetry={() => void verifyCredential()}
      busy={credentialVerifying}
    />
  );
}

/* ------------------------------------------------- shared list controls -- */

/** Retained-roster refresh notice; callers fix phrase, wait and announcement behaviour. */
function RetainedRefreshNotice({
  phrase,
  onRetry,
  busy,
  paused,
  disabledUntil,
  announceOnMount,
  alert,
}: {
  phrase: string;
  onRetry: () => void;
  busy: boolean;
  paused: boolean;
  disabledUntil?: number;
  announceOnMount?: boolean;
  alert?: boolean;
}) {
  return (
    <PartialNotice
      failedCount={1}
      phrase={phrase}
      onRetry={onRetry}
      retryAccessibilityLabel="Retry member list"
      busy={busy}
      paused={paused}
      disabledUntil={disabledUntil}
      announceOnMount={announceOnMount}
      alert={alert}
    />
  );
}

function LoadMoreButton({
  block = false,
  loading,
  offline,
  onLoadMore,
}: {
  block?: boolean;
  loading: boolean;
  offline: boolean;
  onLoadMore: () => void;
}) {
  return (
    <Button
      label="Load more members"
      variant="secondary"
      block={block}
      loading={loading}
      disabled={loading || offline}
      onPress={onLoadMore}
      accessibilityHint={
        offline ? 'Unavailable while offline' : 'Fetches the next page of members from OpenRouter'
      }
    />
  );
}

/** The stalled-page remedy: sentence plus the refresh that can reconcile it. */
function StallRemedy({
  block = false,
  loading,
  onRefresh,
}: {
  block?: boolean;
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <>
      <Text variant="caption" tone="tertiary">
        OpenRouter returned no rows for the next page but reports more members. Pull to refresh to
        reconcile the list.
      </Text>
      <Button
        label="Refresh list"
        variant="secondary"
        block={block}
        loading={loading}
        onPress={onRefresh}
        accessibilityHint="Pull to refresh to reconcile the list."
      />
    </>
  );
}

function LoadMoreErrorState({
  error,
  onRetry,
  busy,
  paused,
}: {
  error: ApiError;
  onRetry: () => void;
  busy: boolean;
  paused: boolean;
}) {
  return <ErrorState error={error} compact onRetry={onRetry} busy={busy} paused={paused} />;
}

/* --------------------------------------------------------------- screen -- */

export default function MembersScreen() {
  const epoch = useCredentialEpoch();
  const tier = useCredentialTier();
  // Epoch-keyed remount: a credential swap must drop screen-local paging
  // state rather than merge the previous account's rows into the new roster.
  return <MembersScreenInner key={`${epoch}:${tier ?? 'none'}`} />;
}

function MembersScreenInner() {
  const theme = useTheme();
  // Reserved match-slot height: scaled manually (RN scales Text line boxes
  // with fontScale, not dp styles). Width/fontScale must not ride
  // useWindowDimensions — its height updates would re-render per IME frame.
  const fontScale = useDisplayFontScale();
  const windowWidth = useMembersWindowWidth();
  const fontScaleSafe = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const router = useRouter();
  // Single-entry Connect: first press arms the ref; further presses drop
  // until focus returns (a press after returning from /connect is fresh).
  const connectPushedRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      connectPushedRef.current = false;
    }, [])
  );
  const handleConnectKey = useCallback(() => {
    if (connectPushedRef.current) return;
    connectPushedRef.current = true;
    router.push({ pathname: '/connect', params: { intent: 'management' } });
  }, [router]);
  const screenInsets = useScreenInsets();
  // Stack route: Screen spends no top inset here; keep the formula so a
  // chrome change cannot strand the pinned block under the status bar.
  const pinnedTopPadding = Math.max(0, screenInsets.edgeTop - screenInsets.top);

  const connected = useIsConnected();
  const canReadMembers = useCan('organization.members');
  const tier = useCredentialTier();
  const queryClient = useQueryClient();
  const query = useOrganizationMembers(tier, canReadMembers);
  const online = useIsOnline();

  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const credentialError = useCredentialStore((s) => s.error);
  // No root `isRevalidating` subscription: its only consumer is the
  // CredentialCheckingError leaf (probe flips must not re-render the root).

  const [search, setSearch] = useState('');
  const [extraMembers, setExtraMembers] = useState<OrganizationMember[]>([]);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const [loadMoreStalled, setLoadMoreStalled] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Raw rows fetched through load-more (duplicates counted): the next offset.
  // The deduped shown length drifts whenever page 1 refetches under us.
  const [fetchedOffset, setFetchedOffset] = useState<number | null>(null);
  const loadMoreGenRef = useRef(0);
  const loadingMoreRef = useRef(false);
  // Extras anchor to the page-1 array identity (structural sharing keeps it
  // on equal refetches); a genuinely new page 1 invalidates the raw cursor.
  const [anchoredPage, setAnchoredPage] = useState(query.data);
  const prevAnchorRef = useRef(anchoredPage);
  useEffect(() => {
    if (prevAnchorRef.current === anchoredPage) return;
    prevAnchorRef.current = anchoredPage;
    loadMoreGenRef.current += 1;
    loadingMoreRef.current = false;
    // Clear the spinner even when the in-flight fetch's finally skips it on
    // generation mismatch and no extras/cursor exist yet (first load-more).
    setLoadingMore(false);
  }, [anchoredPage]);
  if (anchoredPage !== query.data) {
    setAnchoredPage(query.data);
    // Unconditional: a new page 1 must clear latches/errors even when no
    // extras or cursor were ever held. Resetting empty state is a no-op.
    setLoadingMore(false);
    setExtraMembers([]);
    setFetchedOffset(null);
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
    setLoadMoreError(null);
    setLoadMoreStalled(false);
  }
  const members = useMemo<OrganizationMember[]>(
    () => mergeMemberPages(query.data ?? [], extraMembers),
    [query.data, extraMembers]
  );
  // Server-reported total, or null when unreported (null asserts no total).
  // Freshest page-1 total wins; max-ing with an older load-more total would
  // invent a phantom shortfall after the server total shrank.
  const totalCount: number | null = query.totalCount ?? fetchedTotal;

  const deferredSearch = useDeferredValue(search);
  const needle = deferredSearch.trim().toLowerCase();
  const filtering = needle.length > 0;
  // Haystacks built only while searching (keyed on the boolean, not each
  // keystroke) and released when the search clears.
  const indexedMembers = useMemo(
    () =>
      filtering
        ? members.map((member) => ({
            member,
            haystack: `${memberName(member).toLowerCase()}\n${member.email?.trim().toLowerCase() ?? ''}`,
          }))
        : [],
    [filtering, members]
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

  /**
   * Personal-account case: empty successful roster, or this route's
   * not-visible error over an empty roster. Neutral empty state either way;
   * other errors keep ErrorState. An empty page with a positive total is a
   * shortfall (see the branch in `listEmpty`), not a personal account.
   */
  const apiError = query.isError ? toApiError(query.error) : null;
  const isNotVisible = apiError?.kind === 'not_found';
  // Not-visible counts as personal only over an empty retained roster:
  // over loaded members (or a zero-match search) a later not-visible
  // refetch must surface the retained-refresh notice, not swap surfaces.
  const isPersonalAccount =
    (isNotVisible && members.length === 0) ||
    (query.data !== undefined && members.length === 0 && (totalCount === null || totalCount === 0));

  // Held page against the reported total, derived from the response itself.
  const shortfall =
    totalCount !== null && totalCount > members.length ? totalCount - members.length : 0;
  const hasShortfall = shortfall > 0;
  // No reported total is not a proven-complete roster (the fetch may be
  // server-capped): qualify counts to those loaded until an empty page
  // proves the end.
  const totalCountUnknown = totalCount === null;
  const totalUnproven = totalCountUnknown && !loadMoreExhausted;
  const countsQualified = hasShortfall || totalUnproven;

  // Stats follow the filter: while searching they count matches, not the
  // loaded roster.
  const statsSource = filtering ? visibleMembers : members;
  const statsRolesReported = useMemo(
    () => statsSource.filter((member) => Boolean(member.role?.trim())).length,
    [statsSource]
  );
  const statsRolesMissing = statsSource.length - statsRolesReported;

  const matchLineQualifier = hasShortfall
    ? ' among those shown'
    : totalUnproven
      ? ' among those loaded'
      : '';
  const matchLineForShown = (shown: number) =>
    `${formatInteger(shown)} of ${formatInteger(members.length)} ${plural(members.length, 'member')} ${
      shown === 1 ? 'matches' : 'match'
    }${matchLineQualifier}`;
  const matchLine = filtering ? matchLineForShown(visibleMembers.length) : null;
  const zeroMatch = filtering && visibleMembers.length === 0;

  // Reserve lines for the longest match line this roster can settle on, so
  // the slot cannot flip height mid-typing as counts cross digit boundaries.
  const longestMatchLine = [members.length, 1]
    .map(matchLineForShown)
    .reduce((longest, candidate) => (candidate.length > longest.length ? candidate : longest));
  const matchCountSlotHeight =
    theme.type.caption.lineHeight *
    fontScaleSafe *
    reservedMatchCountLines(
      longestMatchLine,
      fontScaleSafe,
      windowWidth,
      theme.type.caption.fontSize
    );

  const membersStatLabel = filtering ? 'Matches' : countsQualified ? 'Members shown' : 'Members';
  const membersStatValue = formatInteger(statsSource.length);
  const membersStatDetail = filtering
    ? hasShortfall && totalCount !== null
      ? `of ${formatInteger(members.length)} loaded · ${formatInteger(totalCount)} total`
      : `of ${formatInteger(members.length)} loaded`
    : totalCount !== null && totalCount >= members.length
      ? `of ${formatInteger(totalCount)} total`
      : totalUnproven
        ? `${formatInteger(members.length)} loaded`
        : 'All loaded';
  const roleStatValue = formatInteger(statsRolesReported);
  const roleScope = hasShortfall ? 'shown' : 'loaded';
  let roleStatDetail: string;
  if (filtering && statsSource.length === 0) {
    roleStatDetail = 'No matching members';
  } else if (statsRolesReported === statsSource.length) {
    roleStatDetail = filtering
      ? 'Every matching member carries one'
      : countsQualified
        ? `Every member ${roleScope} carries one`
        : 'Every member carries one';
  } else if (filtering) {
    roleStatDetail = `${formatInteger(statsRolesMissing)} with no role on the record · of those matching`;
  } else if (countsQualified) {
    roleStatDetail = `${formatInteger(statsRolesMissing)} with no role on the record · of those ${roleScope}`;
  } else {
    roleStatDetail = `${formatInteger(statsRolesMissing)} with no role on the record`;
  }

  // Stable query primitives for the memoized list slots: depending on the
  // whole query object would rebuild them on every keystroke/fetch toggle.
  const queryIsPending = query.isPending;
  const queryIsFetching = query.isFetching;
  const queryIsRefetching = query.isRefetching;
  const queryHasData = query.data !== undefined;
  const queryFetchStatus = query.fetchStatus;
  const refreshPaused = queryFetchStatus === 'paused' || !online;
  const queryDataUpdatedAt = query.dataUpdatedAt;
  const refetchQuery = query.refetch;
  const freshnessError = apiError && members.length > 0 ? apiError : null;
  // Offline/paused refreshes produce no apiError (the request never ran),
  // so retained states key off the paused/offline status directly.
  const isPausedOfflineRefresh = queryHasData && refreshPaused;

  const listRefreshing = refreshing || queryIsRefetching;

  const refreshMembers = useCallback(async () => {
    // In-handler Retry-After gate: iOS strips `enabled` from the native
    // refresh control and every retry funnels here, so refuse while the
    // server-named wait runs instead of earning a fresh deadline.
    if (apiError && retryAfterRemainingMs(apiError) > 0) return;
    // Snapshot latches/dataUpdatedAt: settleOrPaused resolves alike on
    // success, failure and offline-pause, so reconciliation keys off
    // whether fresh page-1 data actually landed (below).
    const snapshotStalled = loadMoreStalled;
    const snapshotExhausted = loadMoreExhausted;
    const membersQueryKey = queryKeys.organizationMembers(
      tier,
      useCredentialStore.getState().epoch
    );
    const beforeUpdatedAt = queryClient.getQueryState(membersQueryKey)?.dataUpdatedAt ?? 0;
    loadMoreGenRef.current += 1;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    // Loaded pages stay during refresh: if the refetch fails/pauses, page 1
    // never advanced so extras remain anchored; a genuinely new page 1
    // discards them via the anchor reset. Generation bump invalidates any
    // in-flight load-more; latches reconcile only on a known outcome.
    setRefreshing(true);
    try {
      // Capture the refetch outcome alongside the settle race: a paused
      // refetch never settles, while a run one reports success even when
      // its dataUpdatedAt matches the snapshot's millisecond.
      let refetchStatus: string | undefined;
      let refetchUpdatedAt: number | undefined;
      const trackedRefetch = refetchQuery().then(
        (result) => {
          refetchStatus = result.status;
          refetchUpdatedAt = result.dataUpdatedAt;
          return result;
        },
        () => {
          refetchStatus = 'error';
          return undefined;
        }
      );
      await settleOrPaused(queryClient, [trackedRefetch]);
      const afterUpdatedAt =
        queryClient.getQueryState(membersQueryKey)?.dataUpdatedAt ??
        refetchUpdatedAt ??
        beforeUpdatedAt;
      const landedFreshData = afterUpdatedAt > beforeUpdatedAt || refetchStatus === 'success';
      if (landedFreshData) {
        // Fresh page-1 data clears the latches (the prescribed remedy) and
        // any stale load-more error; the next empty page re-latches.
        setLoadMoreStalled(false);
        setLoadMoreExhausted(false);
        setLoadMoreError(null);
      } else {
        // Failed/paused: nothing changed, so restore the snapshots rather
        // than resurrect a futile Load-more.
        setLoadMoreStalled(snapshotStalled);
        setLoadMoreExhausted(snapshotExhausted);
      }
    } finally {
      setRefreshing(false);
    }
  }, [queryClient, refetchQuery, apiError, tier, loadMoreStalled, loadMoreExhausted]);

  const loadMoreMembers = useCallback(async () => {
    if (loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const epochAtCall = useCredentialStore.getState().epoch;
    // Direct fetch outside React Query, so also capture the wipe generation:
    // a mid-flight wipe must discard the late page (epoch alone only covers
    // a completed keychain swap).
    const wipeGenerationAtCall = currentWipeGeneration();
    const generation = loadMoreGenRef.current;
    // Bind to the shared credential guard: without an abort signal the
    // client's retry loop would replay the pinned credential after a
    // mid-backoff wipe/disconnect.
    const guard = credentialWriteGuard();
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const offset = fetchedOffset ?? query.data?.length ?? members.length;
      const page = await fetchOrganizationMembers({ offset, limit: 100 }, guard.signal);
      // A refresh/epoch swap/wipe during this fetch owns the list now;
      // appending a mixed-generation page would resurrect deleted rows.
      if (
        useCredentialStore.getState().epoch !== epochAtCall ||
        generation !== loadMoreGenRef.current ||
        !isWipeGenerationCurrent(wipeGenerationAtCall)
      ) {
        return;
      }
      const rows = page.data ?? [];
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const nextOffset = offset + rows.length;
      setFetchedOffset(nextOffset);
      // Exhausted only when an empty page/cursor covers the known total.
      // An empty page while the total exceeds those shown is a stall (the
      // cursor fell behind a shifted page 1), never exhaustion. A
      // duplicate-only page merely advances the cursor.
      if (rows.length === 0) {
        const knownTotal = page.totalCount ?? totalCount;
        if (knownTotal !== null && knownTotal > members.length) {
          setLoadMoreStalled(true);
        } else {
          setLoadMoreExhausted(true);
        }
      } else {
        setLoadMoreStalled(false);
        const fresh = freshMembersAfter(members, page.data);
        if (fresh.length > 0) {
          setExtraMembers((current) => [...current, ...fresh]);
          // Announce growth: the pressed button disables/unmounts, so a
          // screen-reader user would otherwise hear silence. While searching,
          // the settled match line announces instead.
          if (!filtering) {
            const shown = members.length + fresh.length;
            const knownTotal = page.totalCount ?? totalCount;
            announce(
              knownTotal !== null
                ? `Showing ${formatInteger(shown)} of ${formatInteger(knownTotal)} ${plural(knownTotal, 'member')}`
                : `${formatInteger(shown)} ${plural(shown, 'member')} shown`
            );
          }
        }
        if (page.totalCount != null && nextOffset >= page.totalCount) setLoadMoreExhausted(true);
      }
    } catch (error) {
      if (
        guard.signal.aborted ||
        useCredentialStore.getState().epoch !== epochAtCall ||
        generation !== loadMoreGenRef.current ||
        !isWipeGenerationCurrent(wipeGenerationAtCall)
      ) {
        return;
      }
      const loadError = toApiError(error);
      setLoadMoreError(loadError);
      // Say the failure outright on native (web gets the live region);
      // otherwise the press is met with silence.
      if (Platform.OS !== 'web') announce(loadError.message);
      // A 401 here bypasses the cache auth handlers (direct fetch), so
      // force a credential probe instead of presenting a revoked roster.
      if (loadError.kind === 'unauthorized') void useCredentialStore.getState().verify();
    } finally {
      guard.dispose();
      if (generation === loadMoreGenRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [fetchedOffset, filtering, members, query.data, totalCount]);

  // Settled search changes scroll to top so a deep-scrolled viewport is not
  // stranded at the bottom of the shrunken list. Mount does not scroll.
  const listRef = useRef<FlatList<RosterItem>>(null);
  const searchInputRef = useRef<TextInput>(null);
  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);
  const clearSearch = useCallback(() => {
    setSearch('');
    scrollToTop();
    // The pressed Clear button unmounts with this press, so land focus on
    // the still-mounted pinned input and announce the restored roster.
    announce(
      `Search cleared, showing ${formatInteger(members.length)} ${plural(members.length, 'member')}`
    );
    const input = searchInputRef.current;
    if (input != null) {
      try {
        input.focus?.();
        if (Platform.OS === 'ios') {
          const target = findNodeHandle(input as never) ?? input;
          if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
        }
      } catch {
        // Focus is best-effort only.
      }
    }
  }, [members.length, scrollToTop]);

  const previousNeedleRef = useRef(needle);
  useEffect(() => {
    if (needle === previousNeedleRef.current) return;
    previousNeedleRef.current = needle;
    scrollToTop();
  }, [needle, scrollToTop]);

  // Announce the settled match count after a typing pause (the visible
  // line is silent on iOS); once per distinct line, re-armed on clear.
  const lastAnnouncedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!filtering || matchLine === null) {
      lastAnnouncedRef.current = null;
      return;
    }
    if (lastAnnouncedRef.current === matchLine) return;
    const timer = setTimeout(() => {
      lastAnnouncedRef.current = matchLine;
      announce(matchLine);
    }, ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filtering, matchLine]);

  const hasMembers = members.length > 0;
  // Retained refresh trouble over a loaded roster needs an operable retry
  // in the header (FreshnessNote's action only toggles the timestamp).
  // Not-visible still counts here when members are retained.
  const retainedRefreshFailed = Boolean(
    queryHasData && apiError && !(isNotVisible && members.length === 0)
  );
  const showRetainedRefreshNotice = retainedRefreshFailed || isPausedOfflineRefresh;
  const refreshRetryAfterUntil = apiError?.retryAfterUntil;

  const listHeader = useMemo(
    () => (
      <View style={styles.header}>
        {hasMembers ? (
          <Text variant="callout" tone="secondary">
            The organization that owns this Management key. A personal account has no members — an
            empty list is normal.
          </Text>
        ) : null}

        {hasMembers ? (
          <View style={styles.headerGroup}>
            <Surface level="base" padding={theme.spacing.lg}>
              <View style={styles.statRow}>
                <Stat
                  label={membersStatLabel}
                  value={membersStatValue}
                  detail={membersStatDetail}
                  detailLines={6}
                  reserveLabelLines
                  style={styles.statCell}
                />
                <Stat
                  label="With a role"
                  value={roleStatValue}
                  detail={roleStatDetail}
                  detailLines={6}
                  reserveLabelLines
                  style={styles.statCell}
                />
              </View>

              <View style={{ marginTop: theme.spacing.lg }}>
                <FreshnessNote
                  timestamp={queryDataUpdatedAt || null}
                  suffix=""
                  error={freshnessError}
                />
              </View>
            </Surface>

            {showRetainedRefreshNotice ? (
              <RetainedRefreshNotice
                phrase={
                  isPausedOfflineRefresh && !retainedRefreshFailed
                    ? OFFLINE_REFRESH_PHRASE
                    : FAILED_REFRESH_PHRASE
                }
                onRetry={refreshMembers}
                busy={queryIsFetching}
                paused={refreshPaused}
                disabledUntil={retainedRefreshFailed ? refreshRetryAfterUntil : undefined}
                alert={false}
              />
            ) : null}

            {hasShortfall && !filtering && totalCount !== null ? (
              <Notice
                tone="info"
                title={`Showing ${formatInteger(members.length)} of ${formatInteger(totalCount)} members`}
                body={`OpenRouter pages this roster and this screen reads one page per refresh, so ${formatInteger(shortfall)} ${plural(shortfall, 'member is', 'members are')} not listed here. The counts above are of those shown. Tap Load more members below to keep listing them.`}
              />
            ) : null}

            {totalUnproven && !filtering ? (
              <Notice
                tone="info"
                title={`Showing ${formatInteger(members.length)} loaded ${plural(members.length, 'member')}`}
                body="OpenRouter did not report a total for this roster, so more members may exist beyond those loaded. The counts above are of those loaded. Tap Load more members below to keep listing them."
              />
            ) : null}
          </View>
        ) : null}
      </View>
    ),
    [
      hasMembers,
      theme,
      membersStatLabel,
      membersStatValue,
      membersStatDetail,
      roleStatValue,
      roleStatDetail,
      queryDataUpdatedAt,
      freshnessError,
      hasShortfall,
      filtering,
      totalCount,
      totalUnproven,
      members.length,
      shortfall,
      showRetainedRefreshNotice,
      retainedRefreshFailed,
      isPausedOfflineRefresh,
      refreshMembers,
      queryIsFetching,
      refreshPaused,
      refreshRetryAfterUntil,
    ]
  );

  const listEmpty = useMemo(() => {
    const retainedNotice = isPausedOfflineRefresh ? (
      <RetainedRefreshNotice
        phrase={OFFLINE_REFRESH_PHRASE}
        onRetry={refreshMembers}
        busy={queryIsFetching}
        paused={refreshPaused}
      />
    ) : queryHasData && apiError && !isNotVisible ? (
      <RetainedRefreshNotice
        phrase={FAILED_REFRESH_PHRASE}
        onRetry={refreshMembers}
        busy={queryIsFetching}
        paused={refreshPaused}
        disabledUntil={apiError.retryAfterUntil}
        announceOnMount
      />
    ) : null;
    const searchPrefix =
      'Search checks the name each member is listed under and their email address';
    const searchScope = `among the ${formatInteger(members.length)} ${plural(members.length, 'member')} ${
      hasShortfall ? 'shown' : 'loaded'
    } here.`;
    const zeroMatchBody = loadMoreStalled
      ? `${searchPrefix}, ${searchScope}${
          hasShortfall
            ? ` ${formatInteger(shortfall)} more ${plural(shortfall, 'is', 'are')} not loaded yet.`
            : ''
        } Pull to refresh to reconcile the list.`
      : hasShortfall
        ? `${searchPrefix}, ${searchScope} ${formatInteger(shortfall)} more ${plural(shortfall, 'is', 'are')} not loaded yet — load more members to search the rest of the roster.`
        : totalUnproven
          ? `${searchPrefix}, ${searchScope} Load more members to search any beyond those loaded.`
          : `${searchPrefix}.`;
    if (isOfflinePending(queryIsPending, queryFetchStatus, online)) {
      return (
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={refreshMembers}
          busy={queryIsFetching}
          paused={refreshPaused}
        />
      );
    }
    if (queryIsPending) {
      return <MembersSkeleton rows={6} />;
    }
    if (apiError && !isNotVisible && !queryHasData) {
      return (
        <ErrorState
          error={apiError}
          onRetry={refreshMembers}
          busy={queryIsFetching}
          paused={refreshPaused}
        />
      );
    }
    if (isPersonalAccount) {
      return (
        <View style={{ gap: theme.spacing.md }}>
          {retainedNotice}
          <EmptyState
            title="Personal account"
            body="This account has no organization members. Nothing is broken."
            action={
              <Button
                label="Check again"
                variant="secondary"
                loading={queryIsFetching}
                disabled={refreshPaused}
                accessibilityHint={refreshPaused ? 'Unavailable while offline' : undefined}
                onPress={refreshMembers}
              />
            }
          />
        </View>
      );
    }
    if (queryHasData && members.length === 0 && totalCount !== null && totalCount > 0) {
      // Empty first page with positive total: shortfall, not personal.
      // Load more offsets from the raw page-1 length.
      return (
        <View style={{ gap: theme.spacing.md }}>
          {/* Retained-refresh notice (no header on an empty roster). */}
          {retainedNotice}
          {loadMoreError ? (
            <LoadMoreErrorState
              error={loadMoreError}
              onRetry={() => void loadMoreMembers()}
              busy={loadingMore}
              paused={refreshPaused}
            />
          ) : null}
          <EmptyState
            title="No members listed yet"
            body={`OpenRouter reports ${formatInteger(totalCount)} ${plural(totalCount, 'member')} for this organization, but the page loaded here came back empty.${
              loadMoreStalled
                ? ' Pull to refresh to reconcile the list.'
                : loadMoreExhausted
                  ? ''
                  : ' Load more members to list them.'
            }`}
            action={
              loadMoreStalled ? (
                <View style={{ gap: theme.spacing.sm }}>
                  <StallRemedy loading={queryIsFetching} onRefresh={refreshMembers} />
                </View>
              ) : loadMoreExhausted ? (
                <Text variant="caption" tone="tertiary">
                  OpenRouter returned no further members.
                </Text>
              ) : (
                <LoadMoreButton
                  loading={loadingMore}
                  offline={!online}
                  onLoadMore={() => void loadMoreMembers()}
                />
              )
            }
          />
        </View>
      );
    }
    if (zeroMatch) {
      return (
        <View style={{ gap: theme.spacing.md }}>
          {/* Load-more failure beside its button. */}
          {loadMoreError ? (
            <LoadMoreErrorState
              error={loadMoreError}
              onRetry={() => void loadMoreMembers()}
              busy={loadingMore}
              paused={refreshPaused}
            />
          ) : null}
          <EmptyState
            compact
            title={`No members match “${deferredSearch.trim()}”`}
            body={zeroMatchBody}
            action={
              <View style={styles.emptyActions}>
                {loadMoreStalled ? (
                  <StallRemedy loading={queryIsFetching} onRefresh={refreshMembers} />
                ) : countsQualified && !loadMoreExhausted ? (
                  <LoadMoreButton
                    loading={loadingMore}
                    offline={!online}
                    onLoadMore={() => void loadMoreMembers()}
                  />
                ) : null}
                <Button label="Clear search" variant="secondary" onPress={clearSearch} />
              </View>
            }
          />
        </View>
      );
    }
    return null;
  }, [
    queryIsPending,
    queryFetchStatus,
    refreshPaused,
    online,
    queryIsFetching,
    apiError,
    isNotVisible,
    queryHasData,
    isPersonalAccount,
    isPausedOfflineRefresh,
    refreshMembers,
    theme,
    zeroMatch,
    deferredSearch,
    hasShortfall,
    totalCount,
    totalUnproven,
    countsQualified,
    loadMoreError,
    members.length,
    shortfall,
    loadMoreExhausted,
    loadMoreStalled,
    loadingMore,
    loadMoreMembers,
    clearSearch,
  ]);

  const listFooter = useMemo(
    () =>
      members.length > 0 ? (
        <View style={[styles.footer, { gap: theme.spacing.sm }]}>
          {/* Load more is the discovery path until exhausted. */}
          {hasShortfall || totalCount === null ? (
            <View style={{ gap: theme.spacing.sm }}>
              {/* Zero-match: error renders in the empty state instead. */}
              {loadMoreError && !zeroMatch ? (
                <LoadMoreErrorState
                  error={loadMoreError}
                  onRetry={() => void loadMoreMembers()}
                  busy={loadingMore}
                  paused={refreshPaused}
                />
              ) : null}
              {/* Zero-match: empty state offers the remedy instead. */}
              {loadMoreStalled && !zeroMatch ? (
                <View style={{ gap: theme.spacing.sm }}>
                  <StallRemedy block loading={queryIsFetching} onRefresh={refreshMembers} />
                </View>
              ) : !loadMoreExhausted ? (
                zeroMatch ? null : (
                  <LoadMoreButton
                    block
                    loading={loadingMore}
                    offline={!online}
                    onLoadMore={() => void loadMoreMembers()}
                  />
                )
              ) : (
                <Text variant="caption" tone="tertiary">
                  OpenRouter returned no further members.
                </Text>
              )}
            </View>
          ) : null}
          <PrivacyNote />
        </View>
      ) : null,
    [
      members.length,
      theme,
      hasShortfall,
      totalCount,
      loadMoreError,
      loadMoreExhausted,
      loadMoreStalled,
      zeroMatch,
      loadingMore,
      loadMoreMembers,
      refreshMembers,
      queryIsFetching,
      refreshPaused,
      online,
    ]
  );

  const refreshControl = useMemo(
    () => <MembersRefreshControl refreshing={listRefreshing} onRefresh={refreshMembers} />,
    [listRefreshing, refreshMembers]
  );

  // Credential gates: settled checking+error with no profile renders the
  // retryable error and must precede the skeleton branch; checking with a
  // profile keeps the skeleton (no verdict yet).
  if (!connected && credentialError && credentialStatus === 'checking') {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={MEMBERS_SCREEN_OPTIONS} />
        <CredentialCheckingError />
      </Screen>
    );
  }
  if (!connected && (credentialPending || credentialStatus === 'checking')) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={MEMBERS_SCREEN_OPTIONS} />
        <MembersSkeleton rows={6} />
      </Screen>
    );
  }
  if (!connected) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={MEMBERS_SCREEN_OPTIONS} />
        <NoKeyState
          headline={
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to see members.'
              : 'Connect an OpenRouter Management key to see members of your organization, if this account has one.'
          }
          primaryAction={<Button label="Connect a key" block onPress={handleConnectKey} />}
        />
      </Screen>
    );
  }

  if (!canReadMembers) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={MEMBERS_SCREEN_OPTIONS} />
        <ManagementGate capability="organization.members" />
      </Screen>
    );
  }

  return (
    <Screen
      scroll={false}
      testID="members-screen"
      onRefresh={refreshMembers}
      refreshTitle={queryDataUpdatedAt > 0 ? formatLastUpdated(queryDataUpdatedAt) : undefined}
      refreshing={listRefreshing}
      refreshDisabledUntil={apiError?.retryAfterUntil}
    >
      <Stack.Screen options={MEMBERS_SCREEN_OPTIONS} />
      {/* Search pinned above the list so it stays reachable when scrolled deep. */}
      {hasMembers ? (
        <View
          testID="members-pinned-controls"
          style={[
            styles.pinned,
            {
              borderBottomColor: theme.colors.border,
              paddingTop: pinnedTopPadding + theme.spacing.sm,
            },
          ]}
        >
          <TextField
            variant="search"
            inputRef={searchInputRef}
            accessibilityLabel="Search members by name or email"
            value={search}
            onChangeText={setSearch}
            placeholder="Search by name or email"
            // Email fragments are PII-dense: keep them out of autofill/history.
            autoComplete="off"
            returnKeyType="search"
            onSubmitEditing={scrollToTop}
            onClear={clearSearch}
            clearAccessibilityLabel="Clear search"
            testID="members-search"
          />
          {/* Reserved slot: always mounted at reserved height, hidden while empty. */}
          <View
            testID="members-match-slot"
            style={{ minHeight: matchCountSlotHeight }}
            accessibilityElementsHidden={!filtering}
            importantForAccessibility={filtering ? undefined : 'no-hide-descendants'}
          >
            {filtering && matchLine ? (
              <Text variant="caption" tone="tertiary" tabular testID="members-match-count">
                {matchLine}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
      <FlatList
        ref={listRef}
        testID="members-list"
        style={styles.flex}
        // Pinned block clears the top inset; UIKit must not pad again.
        contentInsetAdjustmentBehavior="never"
        data={rosterItems}
        keyExtractor={rosterKeyExtractor}
        renderItem={renderRosterItem}
        ItemSeparatorComponent={ItemSeparator}
        initialNumToRender={6}
        maxToRenderPerBatch={5}
        windowSize={3}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.listContent}
        refreshControl={refreshControl}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        ListFooterComponent={listFooter}
      />
    </Screen>
  );
}

/* ---------------------------------------------------------- privacy note -- */

/**
 * Provenance note for other people's addresses: from the OpenRouter
 * organization, held only in memory while open, never written to disk.
 */
function PrivacyNote() {
  const theme = useTheme();
  return (
    <Surface level="base" bordered padding={theme.spacing.lg} style={{ gap: theme.spacing.xs }}>
      <View style={styles.noteHeader}>
        <Icon name="lock" size={15} color={theme.colors.textTertiary} />
        <Text variant="overline" tone="tertiary">
          Where these addresses come from
        </Text>
      </View>
      <Text variant="caption" tone="secondary">
        From your OpenRouter organization, read directly. This app holds the list only in memory
        while it is open — never saved to disk. Add or remove members in OpenRouter.
      </Text>
    </Surface>
  );
}

/* ---------------------------------------------------------------- styles -- */

const styles = StyleSheet.create({
  flex: { flex: 1 },
  // 640 cap (mirrors Screen): centred/readable on tablet/web widths.
  listContent: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.huge,
  },
  // Same 640 cap/padding as list content so the field aligns with the cards.
  pinned: {
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: Spacing.sm,
  },
  header: { paddingTop: Spacing.sm, paddingBottom: Spacing.md, gap: Spacing.md },
  headerGroup: { gap: Spacing.md },
  footer: { paddingTop: Spacing.lg },
  emptyActions: { gap: Spacing.sm, alignSelf: 'stretch' },
  separator: { height: Spacing.sm },
  // See renderRosterItem: header attaches to the following group.
  roleHeader: { marginTop: Spacing.md },
  rowCard: { overflow: 'hidden' },
  skeletonRow: { flexDirection: 'row', alignItems: 'center', minHeight: 56 },
  skeletonText: { flex: 1 },
  statRow: { flexDirection: 'row', gap: Spacing.md },
  // Each stat takes half the row so they cannot collide on narrow phones.
  statCell: { flex: 1, minWidth: 0 },
  noteHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
});
