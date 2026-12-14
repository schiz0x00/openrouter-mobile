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
 *     failures (network, 5xx) where retrying can help. An empty first page
 *     *with a positive reported total* is neither: the server says members
 *     exist, so the shortfall treatment (with its Load-more action) renders
 *     instead of the personal-account state.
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
 *     (`null`) no total is asserted either — counts are labelled as counts
 *     of those *loaded* and Load more stays offered (an empty page then
 *     proves the end) rather than a server-capped first page reading as a
 *     complete roster.
 *   - **Search is pinned, like Models/Keys.** The search field lives above
 *     the list, not in its scrolling header, so it stays reachable however
 *     deep the reader has scrolled a large roster; a settled search returns
 *     the list to its top and announces how many loaded members match. The
 *     stats tiles follow the filter while a search is applied, so the header
 *     never asserts unfiltered totals over a filtered list.
 *
 * The roster is a virtualized `FlatList` under `Screen scroll={false}` (the
 * Models/Keys precedent): a large organization roster is hundreds of rows,
 * and mounting all of them in a `ScrollView` is mount-time jank on a low-end
 * phone. Role grouping is preserved by flattening the groups into list items
 * — a header item per role only when more than one role is present, so the
 * single-role roster stays one flat list with no heading over itself.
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

/** Pause after the last keystroke before the result count is announced. */
const ANNOUNCE_DEBOUNCE_MS = 500;

/**
 * Conservative average glyph advance for the caption match line, as a
 * fraction of the font size: lowercase prose averages near 0.5em, but the
 * line is mostly tabular digits, commas and spaces at the boundaries, so
 * 0.62em overestimates the width on purpose — erring toward reserving the
 * second line costs one blank pinned line, erring the other way re-shoves
 * the roster when the settled line wraps.
 */
const MATCH_LINE_CHAR_WIDTH_FACTOR = 0.62;
/** The pinned search block's 640dp content cap (`styles.pinned`). */
const PINNED_MAX_WIDTH = 640;

/**
 * The window width alone, without `useWindowDimensions`' whole-screen
 * re-render on every dimension change. That hook setStates a fresh object
 * when *any* field changes — height included — and Android's
 * `windowSoftInputMode=adjustResize` streams height-only events for every
 * keyboard frame, so tapping the pinned search field re-rendered this
 * entire screen per frame while the IME slid (the ManagementGate fix).
 * This hook seeds from a one-time `Dimensions.get` and updates state only
 * when the width itself actually changes; height-only resizes (keyboard,
 * split-drag vertical) never reach a render. Font scale rides the shared
 * `useDisplayFontScale` store for the same reason. Exported for the
 * height-only-resize pin in the suite.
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
 * How many lines the reserved match-count slot must hold so the settled
 * match line never grows it mid-typing: one when the longest line this
 * roster can produce fits the pinned block's content width at this
 * fontScale, two when it would wrap. A bare `fontScale < 1.3 && width >=
 * 360` rule still wraps long counts at 1.2x/360dp (the qualifier suffixes
 * and five/seven-digit counts are the difference), so the estimate runs
 * off the actual longest-line string and the actual window width.
 * Unknown/non-positive dimensions reserve two — the safe direction.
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

/** Stable navigation options: one object identity for every render. */
const MEMBERS_SCREEN_OPTIONS = { title: 'Members' } as const;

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
/**
 * Per-object memo for `memberName` / `memberIdentityKey`. Parsed member
 * objects are immutable and structurally shared by React Query's cache
 * across refetches, so one computation per distinct object serves every
 * pass (merge, fresh-count, roster build, row render, search haystack)
 * instead of recomputing the name/identity chain for the whole roster on
 * every load-more append and settled search keystroke. A `WeakMap` releases
 * each entry with the roster object it describes.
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
 * The member's id, trimmed, or `undefined` when there is none to key on.
 * The schema admits `''` (and whitespace-only) ids; every identity/merge/
 * roster-key decision must treat those as id-less, so they take the
 * occurrence path instead of colliding on one empty FlatList key.
 */
function trimmedMemberId(member: OrganizationMember): string | undefined {
  const id = member.id?.trim();
  return id ? id : undefined;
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

/* ------------------------------------------------------- member identity -- */

/**
 * The index-free identity used to recognise the *same* member across pages.
 *
 * With an API id that is the whole story. Without one, the identity is
 * `name:email:role` — role included, because the same name + email with two
 * different roles are two members the old email:name scheme collapsed into
 * one (the second never rendered, and a whole page of them read as an
 * exhausted roster). The schema has no `name` field (first/last only), so
 * the display name from `memberName` is the name this identity uses; the
 * phantom `member.name` the old positional keys read is gone.
 *
 * Exact duplicates (same name, email and role, no id) are indistinguishable
 * in the data, so this key alone cannot tell two of them apart — callers
 * count occurrences per identity (see `mergeMemberPages`) and use that
 * counter only for React-key uniqueness, never to invent a distinction.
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
 * Page 1 plus any load-more extras, deduped across the join.
 *
 * Ids dedupe outright, including duplicates *within* page 1 (which used to
 * render as duplicate FlatList keys). Id-less rows dedupe by occurrence:
 * the n-th extra with a given identity is a new member only once page 1's
 * occurrences of that identity are accounted for. That is what stops a
 * refetch that promotes a page-2 id-less member into page 1 from rendering
 * them twice (the old index-based key never matched across pages), while
 * still keeping genuinely distinct rows that merely share an identity —
 * including the all-null rows the old scheme collapsed into one.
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
 * The incoming page rows that are not already held, by the same identity +
 * occurrence rule as `mergeMemberPages`: a second id-less row sharing an
 * identity already held once is fresh, a first copy of it is not.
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
    // Normalized (trimmed + lowercased) like `memberIdentityKey`'s role, so
    // 'admin' and 'Admin' are one group under one 'Admin' heading instead of
    // two groups that both capitalize to the same label with split counts.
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
 * One `FlatList` item: either a role header (present only in the multi-role
 * case) or a member row. Flattening the groups this way virtualizes the whole
 * roster — headers included — instead of mounting every row of every group.
 */
type RosterItem =
  | { type: 'header'; key: string; label: string; count: number }
  | { type: 'member'; key: string; member: OrganizationMember; grouped: boolean };

function buildRosterItems(groups: RoleGroup[], grouped: boolean): RosterItem[] {
  const items: RosterItem[] = [];
  // Occurrence counter per identity: id-less duplicates get unique React
  // keys (`identity#n`) without the counter ever pretending to distinguish
  // them as members — `mergeMemberPages` already decided which rows render.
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
      // Namespaced member keys: the FlatList shares one key space with the
      // `header-…` role headers, and the schema admits arbitrary string ids,
      // so a raw id of `header-admin` (or one equal to another member's
      // `name:email:role#0` identity key) would duplicate a header/identity
      // key and hand FlatList the wrong cell to reuse. The `member-id:` /
      // `member-identity:` prefixes are disjoint by construction (the char
      // after `member-id` is `:` in one and `e` in the other), so no id —
      // however crafted — can collide with an identity key either.
      // Trimmed-truthy id (see `trimmedMemberId`): an `''`/whitespace id
      // must take the occurrence path like every other id-less row, never
      // collapse onto the shared empty-string FlatList key.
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
      // Grouped: the role header directly above this row states the role, so
      // repeating it per row at full body size in a trailing column capped
      // at 45% of the row starved name+email to ~103dp at 360dp — merely to
      // echo the header (or repeat "Role not reported"). Suppress it
      // entirely; the header is adjacent in traversal.
      // Ungrouped (single role): demote the role to the caption `detail`
      // slot with no callout `value`, so the trailing column shrink-wraps
      // and the name/email main column reclaims the width.
      detail={grouped ? undefined : roleText}
      // One composed stop for the whole row: without a label `ListRow`
      // returns its body bare and every text becomes its own screen-reader
      // stop — multiple stops per person over a roster of hundreds.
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

// Module-level and identity-stable, like the workspaces/guardrails lists:
// inline props recreated per render defeat cell bailouts on every keystroke.
const rosterKeyExtractor = (item: RosterItem) => item.key;

const renderRosterItem: ListRenderItem<RosterItem> = ({ item }) => {
  if (item.type === 'header') {
    return (
      <SectionHeader
        title={item.label}
        // The count rides as the header's scope token, so it is announced as
        // part of the heading instead of a bare "2" stop — and spoken with
        // its noun ("Admin, 2 members"), since the visible token alone is a
        // bare count a screen reader would announce noun-less.
        scope={formatInteger(item.count)}
        spokenScope={`${formatInteger(item.count)} ${item.count === 1 ? 'member' : 'members'}`}
        // Proximity fix: separator (8) + this top margin (12) = 20 above the
        // header, against its 8 bottom margin + separator (8) = 16 below —
        // the header now attaches to the group that follows it, not the one
        // scrolled past.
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
 * The loading roster in the loaded roster's shape: bordered rounded cards
 * (`Surface` rows separated by the list's 8pt separator), each an avatar
 * block over the name/email two-line column — and no trailing block. The
 * generic `SkeletonList` promised a 56dp trailing column on borderless
 * rows, so on the slowest networks (where the skeleton dwells longest)
 * every row visibly gained card chrome and lost its right block when data
 * landed. Grouping is unknown at load, so no trailing role detail is
 * promised at all: the grouped case suppresses it entirely, and the
 * ungrouped caption detail is a demoted shrink-wrapped slot, not a
 * fixed-width column.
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
 * The roster list's pull-to-refresh control, as a descendant of `Screen`
 * (the Models/Keys precedent). The screen component that returns `<Screen>`
 * sits *outside* `ScreenRefreshDisabledContext`, so it cannot read the
 * deadline-retired disabled state itself — this wrapper is that reader: it
 * gates the native control with the same Retry-After wait `Screen`'s web
 * pill honours via `refreshDisabledUntil`, retiring at the deadline by
 * `Screen`'s own wake rather than freezing on a parent-computed boolean.
 * `children` forwards untouched (Android clones the refresh element with
 * the scroll view as its child). Props keep the `refreshing`/`onRefresh`
 * names the list memo passes, so existing callers/tests are unchanged.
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
 * The settled `checking` + retained-error state, as a leaf that subscribes
 * to `isRevalidating` itself. The screen root kept that slice only for
 * this branch's `busy` flag, so every foreground probe's
 * `isRevalidating` true→false flip re-rendered the whole connected
 * screen twice during the foreground verify+refetch burst. The root now
 * keeps only the slices that decide its branch (`status`/`error`/
 * `pending`); this leaf alone pays for probe flips, and only while it is
 * the branch actually on screen.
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
  // Reserved-slot height for the match-count line (the `PreviousWindowNote`
  // precedent): RN scales a `Text`'s line box with `fontScale` but not a dp
  // style value, so the slot scales the caption token the same way. How
  // many lines it reserves is computed once the roster and its longest
  // possible match line are known (see `reservedMatchCountLines` below).
  // Neither input may ride `useWindowDimensions`: it setStates on height
  // changes too, and Android's keyboard-resize stream (adjustResize) would
  // re-render this whole screen per IME frame for a slot that reads only
  // fontScale + width. Font scale rides the shared refcounted store
  // (bails unless the scale itself moves); width updates only when the
  // width itself changes (`useMembersWindowWidth`).
  const fontScale = useDisplayFontScale();
  const windowWidth = useMembersWindowWidth();
  const fontScaleSafe = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const router = useRouter();
  // Single-entry Connect: the first press arms the ref, further presses are
  // dropped until the screen regains focus (the user came back from /connect,
  // so a press now is a fresh intent). Resetting on the focus *transition*
  // rather than a fixed timestamp means a legitimately fast round-trip —
  // push, back, press again — is never blocked (the ManagementGate pattern).
  // `useFocusEffect`, not a stateful `useIsFocused` subscription: this ref
  // reset is the only focus consumer, and a stateful subscription re-rendered
  // the whole screen on every blur/focus flip during push/pop transitions.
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
  // Members is a stack route, so `Screen` spends no top inset of its own and
  // this is 0; the formula mirrors Models/Keys so a chrome change cannot
  // strand the pinned block under the status bar.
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
  // No `isRevalidating` subscription at the root: its only consumer is the
  // checking+error branch's retry `busy` flag, now the
  // `CredentialCheckingError` leaf below — a root subscription re-rendered
  // the whole connected screen twice per foreground probe.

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
  // Extras are anchored to the page-1 array identity (structural sharing
  // preserves it on equal refetches). A genuinely new page 1 underneath
  // loaded extras invalidates the raw-offset cursor: reset rather than
  // skip a row forever behind a false "no further members" latch (#17).
  const [anchoredPage, setAnchoredPage] = useState(query.data);
  const prevAnchorRef = useRef(anchoredPage);
  useEffect(() => {
    if (prevAnchorRef.current === anchoredPage) return;
    prevAnchorRef.current = anchoredPage;
    loadMoreGenRef.current += 1;
    loadingMoreRef.current = false;
    // The in-flight fetch's `finally` skips its clear on this generation
    // mismatch, and the render-phase reset below only fires once extras or
    // a cursor exist — during a *first* load-more neither does, so without
    // this the spinner stayed latched forever behind a disabled button
    // (the workspaces precedent).
    setLoadingMore(false);
  }, [anchoredPage]);
  if (anchoredPage !== query.data) {
    setAnchoredPage(query.data);
    // Unconditional: the stall/exhaust latches and load-more error are
    // exactly the state a new page 1 must clear, whether or not any
    // extras/cursor were ever held (the old `extras || cursor` gate let a
    // latched first load-more survive an anchor change). Resetting empty
    // state to empty is a no-op, so there is no reason to gate on it.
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
  // The server-reported roster total, or `null` when the route did not report
  // one. `null` is not zero and not the page length: it means "no total was
  // reported", so no copy on this screen may assert a total from it.
  // The freshest page-1 total wins when the route reports one; keeping a
  // `Math.max` with an older load-more total invented a phantom shortfall
  // after the server total shrank.
  const totalCount: number | null = query.totalCount ?? fetchedTotal;

  const deferredSearch = useDeferredValue(search);
  const needle = deferredSearch.trim().toLowerCase();
  const filtering = needle.length > 0;
  // Search haystacks are built lazily: only while a search is actually
  // entered (keyed on the boolean, not the needle string, so each keystroke
  // does not rebuild them), keyed to the current `members` identity by the
  // memo, and released again when the search clears instead of being held
  // for the screen's lifetime over a roster nobody is searching.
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
  // An empty roster is the personal-account case only when the server does
  // not positively report members exist. An empty first page with
  // `totalCount > 0` (an offset/limit inconsistency) is a shortfall, not a
  // personal account: telling the user "nothing is broken" while the server
  // total says otherwise, with no Load-more escape from the empty page,
  // stranded the roster. It renders the shortfall treatment in `listEmpty`.
  // The not-visible term is gated on an empty retained roster exactly like
  // `retainedRefreshFailed` below: over a loaded roster a later not-visible
  // refetch (org dissolved, key re-scoped — no epoch change) must not swap
  // the retained members for the personal-account empty state — and under a
  // zero-match search it must not hijack the zero-match state either (the
  // personal branch precedes it in `listEmpty`, and its own notice requires
  // `!isNotVisible`, so it added no retry there).
  const isPersonalAccount =
    (isNotVisible && members.length === 0) ||
    (query.data !== undefined && members.length === 0 && (totalCount === null || totalCount === 0));

  // The page held against the total the route reported. Derived from the
  // response itself rather than an assumed page size, which is the only
  // version of this that cannot be wrong (the guardrails shortfall pattern).
  const shortfall =
    totalCount !== null && totalCount > members.length ? totalCount - members.length : 0;
  const hasShortfall = shortfall > 0;
  // No reported total is not a complete roster: the initial fetch passes no
  // limit, so a server-capped page that omits `total_count` is
  // indistinguishable from a complete one. Until a load-more empty page
  // proves the end (`loadMoreExhausted`), counts are qualified to those
  // loaded exactly as a known shortfall qualifies them to those shown, and
  // Load more remains the discovery path.
  const totalCountUnknown = totalCount === null;
  const totalUnproven = totalCountUnknown && !loadMoreExhausted;
  const countsQualified = hasShortfall || totalUnproven;

  // While a search is applied the stats tiles count the *matches*, not the
  // loaded roster — asserting unfiltered totals over a filtered list read
  // exactly like a broken filter. The match line under the pinned search
  // (and its debounced announcement) states the same figures in words:
  // "3 of 47 members match", qualified to the loaded pages when the roster
  // is short of the reported total.
  const statsSource = filtering ? visibleMembers : members;
  const statsRolesReported = useMemo(
    () => statsSource.filter((member) => Boolean(member.role?.trim())).length,
    [statsSource]
  );
  const statsRolesMissing = statsSource.length - statsRolesReported;

  const matchLine = filtering
    ? `${formatInteger(visibleMembers.length)} of ${formatInteger(members.length)} member${
        members.length === 1 ? '' : 's'
      } ${visibleMembers.length === 1 ? 'matches' : 'match'}${
        hasShortfall ? ' among those shown' : totalUnproven ? ' among those loaded' : ''
      }`
    : null;
  const zeroMatch = filtering && visibleMembers.length === 0;

  // Reserved match-count slot height (see the dimensions call above):
  // one scaled caption line when the longest match line this roster can
  // settle on fits the pinned block on one line at this fontScale/width,
  // two when it would wrap. The longest is estimated over both verb
  // shapes ("k matches" at shown=1 is longer than "k match" for the same
  // digit count, and shown=members.length carries the widest counts) so
  // the reserve cannot flip mid-typing as the visible count crosses a
  // digit boundary — that flip is itself the shove the slot exists to
  // prevent. At 1.0x on a 360dp phone the typical line fits one line, so
  // the permanent two-line reserve taxed every visit with a blank band.
  const matchLineQualifier = hasShortfall
    ? ' among those shown'
    : totalUnproven
      ? ' among those loaded'
      : '';
  const matchLineForShown = (shown: number) =>
    `${formatInteger(shown)} of ${formatInteger(members.length)} member${
      members.length === 1 ? '' : 's'
    } ${shown === 1 ? 'matches' : 'match'}${matchLineQualifier}`;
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
    : hasShortfall && totalCount !== null
      ? `of ${formatInteger(totalCount)} total`
      : totalUnproven
        ? `${formatInteger(members.length)} loaded`
        : totalCount !== null && totalCount >= members.length
          ? `of ${formatInteger(totalCount)} total`
          : 'All loaded';
  const roleStatValue = formatInteger(statsRolesReported);
  const roleStatDetail = filtering
    ? statsSource.length === 0
      ? 'No matching members'
      : statsRolesReported === statsSource.length
        ? 'Every matching member carries one'
        : `${formatInteger(statsRolesMissing)} with no role on the record · of those matching`
    : countsQualified
      ? statsRolesReported === statsSource.length
        ? hasShortfall
          ? 'Every member shown carries one'
          : 'Every member loaded carries one'
        : `${formatInteger(statsRolesMissing)} with no role on the record · of those ${
            hasShortfall ? 'shown' : 'loaded'
          }`
      : statsRolesReported === statsSource.length
        ? 'Every member carries one'
        : `${formatInteger(statsRolesMissing)} with no role on the record`;

  // Stable primitives for the memoized list slots below (the workspaces
  // precedent): the whole query object is a fresh identity every render, and
  // depending on it would rebuild the header/footer/empty elements — and
  // re-render the list — on every keystroke, fetch toggle and online flap.
  const queryIsPending = query.isPending;
  const queryIsFetching = query.isFetching;
  const queryIsRefetching = query.isRefetching;
  const queryHasData = query.data !== undefined;
  const queryFetchStatus = query.fetchStatus;
  const queryDataUpdatedAt = query.dataUpdatedAt;
  const refetchQuery = query.refetch;
  const freshnessError = apiError && members.length > 0 ? apiError : null;
  // A refresh attempted while offline/paused produces no `apiError` — the
  // request never ran — so retained-data states must key off the paused
  // fetch status (or being offline) directly, as the personal-account
  // empty state does below.
  const isPausedOfflineRefresh = queryHasData && (queryFetchStatus === 'paused' || !online);

  const listRefreshing = refreshing || queryIsRefetching;

  const refreshMembers = useCallback(async () => {
    // In-handler Retry-After gate (the Models precedent): the disabled
    // controls stop the invitation, but iOS strips `enabled` from the
    // native RefreshControl and every ErrorState/PartialNotice retry on
    // this screen funnels through here — so the handler itself refuses
    // while the server-named wait on the current read still runs, instead
    // of re-firing and earning a fresh full deadline.
    if (apiError && retryAfterRemainingMs(apiError) > 0) return;
    // Snapshot the load-more latches + the read's `dataUpdatedAt` before
    // awaiting. `settleOrPaused` resolves identically on success, on
    // failure, and on an offline-paused refetch that never ran, so the
    // settled reconciliation below keys off whether this refresh actually
    // landed fresh page-1 data — not off settle alone. Clearing the
    // latches unconditionally on settle resurrected a futile Load-more
    // after a failed/paused pull (the stall explanation vanished before
    // the remedy did anything); never clearing them stranded a
    // deep-identical successful refresh (structural sharing preserves the
    // page-1 identity, so the anchoredPage reset never fires) behind the
    // stale latch and its Load-more error forever.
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
    // Loaded pages 2+ stay on screen for the whole refresh: clearing them at
    // the start blanked the tail (counts dropped, scroll collapsed, an empty
    // page 1 flashed the full empty state and unmounted the pinned search)
    // for as long as a slow refetch merely took. No restore is needed
    // either — if the refetch fails or pauses offline, page 1 in the query
    // never advanced, so the extras are still anchored to it; if it
    // genuinely lands a new page 1, the anchoredPage identity reset above
    // discards them exactly then. Bumping the generation also invalidates
    // any in-flight Load-more page. The stall/exhaust latches likewise
    // stay put for the flight (their Refresh remedies show the in-flight
    // spinner) and are reconciled only once the outcome is known.
    setRefreshing(true);
    try {
      // Capture the refetch's own outcome alongside the settle race: on a
      // paused-offline refetch this promise never settles (only
      // `settleOrPaused`'s pausedPromise resolves the await), while a run
      // refetch reports `status: 'success'` even when its `dataUpdatedAt`
      // lands in the same millisecond as the snapshot's.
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
      // `settleOrPaused` keeps the latch from hanging forever on a
      // paused-offline refetch, whose promise never settles until
      // reconnect.
      await settleOrPaused(queryClient, [trackedRefetch]);
      const afterUpdatedAt =
        queryClient.getQueryState(membersQueryKey)?.dataUpdatedAt ??
        refetchUpdatedAt ??
        beforeUpdatedAt;
      const landedFreshData = afterUpdatedAt > beforeUpdatedAt || refetchStatus === 'success';
      if (landedFreshData) {
        // The stall/exhaust latches prescribe exactly this remedy ("Pull to
        // refresh to reconcile"), so a refresh that landed fresh page-1
        // data must clear them — plus any stale Load-more error, whose
        // anchoredPage reset (identity-gated) a deep-identical success
        // never triggers. The next empty page simply re-latches.
        setLoadMoreStalled(false);
        setLoadMoreExhausted(false);
        setLoadMoreError(null);
      } else {
        // Failed or paused-offline: the refresh changed nothing, so the
        // honest terminal/stall state it was meant to reconcile stands —
        // restoring the snapshots keeps the footer from resurrecting a
        // Load-more whose next tap re-fetches the exhausted/stalled offset.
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
    // Capture the wipe generation too: this is a direct fetch outside React
    // Query, so `clearAllLocalData`'s `cancelQueries` cannot reach it. The
    // epoch check alone only covers a swap whose keychain delete succeeded;
    // a wipe landing mid-flight must also discard the late page instead of
    // writing rows back into the just-cleared screen state.
    const wipeGenerationAtCall = currentWipeGeneration();
    const generation = loadMoreGenRef.current;
    // Bind the fetch to the shared credential guard signal: the client's
    // retry loop pins the credential and replays it across backoff sleeps,
    // so without a signal a wipe/disconnect mid-backoff still fired the
    // next attempt presenting the wiped credential. The single exported
    // implementation in `hooks/queries` — never a local mirror, which is
    // how a past hardening of the original silently missed this screen.
    const guard = credentialWriteGuard();
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const offset = fetchedOffset ?? query.data?.length ?? members.length;
      const page = await fetchOrganizationMembers({ offset, limit: 100 }, guard.signal);
      // A pull-refresh (or epoch swap) during this fetch owns the list now:
      // appending its mixed-generation page would resurrect deleted rows and
      // skip inserted ones. Only the epoch was checked before.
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
      // Exhausted only on an empty page that covers the known total (or
      // when the raw cursor covers the total). A duplicate-only page
      // advances the cursor; it is not terminal. An empty page while the
      // server still reports more members than are shown is a stall
      // (#17) — the cursor fell behind a shifted page 1 — never
      // exhaustion: latching here made the footer claim no further
      // members existed.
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
          // Announce the growth (the guardrails/BYOK load-more precedent):
          // the button the user pressed disables mid-flight — dropping web
          // focus — and may unmount entirely when the total is reached, so
          // without this a screen-reader user hears the press, then silence,
          // and must re-traverse to discover the roster grew. While a search
          // filters the list the settled match line announces instead.
          if (!filtering) {
            const shown = members.length + fresh.length;
            const knownTotal = page.totalCount ?? totalCount;
            announce(
              knownTotal !== null
                ? `Showing ${formatInteger(shown)} of ${formatInteger(knownTotal)} ${
                    knownTotal === 1 ? 'member' : 'members'
                  }`
                : `${formatInteger(shown)} ${shown === 1 ? 'member' : 'members'} shown`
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
      // The footer/inline ErrorState mounts at this failure and its
      // announce-on-change seed stays silent on native (web gets its live
      // region), while load-more successes already announce above — so
      // say the failure outright on native, or a screen-reader user hears
      // the press, then silence, and must re-traverse to find the error.
      if (Platform.OS !== 'web') announce(loadError.message);
      // A 401 here bypasses the query/mutation cache auth handlers in the
      // root layout (this fetch never enters the cache), so force a
      // credential probe: a revoked key must not leave the old roster on
      // screen presented as connected until some cached query happens to fail.
      if (loadError.kind === 'unauthorized') void useCredentialStore.getState().verify();
    } finally {
      guard.dispose();
      if (generation === loadMoreGenRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [fetchedOffset, filtering, members, query.data, totalCount]);

  // Pinned search, settled changes land at the top (Models/Keys precedent):
  // searching while scrolled deep must not strand the viewport at the bottom
  // of the shrunken result list. Keyed on the settled deferred term, and
  // mount does not scroll.
  const listRef = useRef<FlatList<RosterItem>>(null);
  const searchInputRef = useRef<TextInput>(null);
  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);
  const clearSearch = useCallback(() => {
    setSearch('');
    scrollToTop();
    // The zero-match empty state's own Clear button unmounts with this
    // press (filtering clears, the roster replaces it), so without a
    // landing spot focus drops to the top of the screen (VoiceOver) or
    // `<body>` (web) — the defect Models/Keys fixed by refocusing the
    // search input. Land on the still-mounted pinned input (native focus
    // plus iOS accessibility focus, the `TextField` clear-refocus pattern;
    // that component refocuses again after its own in-field clear calls
    // this, which is idempotent) and announce the restored roster, since
    // the match-count effect below only resets silently on clear.
    announce(
      `Search cleared, showing ${formatInteger(members.length)} ${
        members.length === 1 ? 'member' : 'members'
      }`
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

  // Announce the settled match count (Models precedent): the visible count
  // line updates silently while typing and `accessibilityLiveRegion` never
  // speaks on iOS, so after a typing pause the count is announced outright —
  // including the zero-match case, whose empty state otherwise appears
  // mid-list unspoken. Only for an applied search, once per distinct line,
  // re-armed when the filter clears.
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

  // The intro earns its place only while there is a roster to introduce —
  // and only once data shows there *is* an organization. While loading it
  // stated "the organization that owns this Management key" as fact over the
  // skeleton, before anyone knew whether this key has an organization at all
  // (a personal key's intro would vanish at the empty state anyway). Over
  // the personal-account empty state it would merely repeat that state in
  // other words, and over an error it would sit above a failure it cannot
  // explain.
  const showIntro = members.length > 0;
  const showHeaderStats = members.length > 0;
  const showSearch = members.length > 0;
  // Retained-data refresh trouble over a non-empty roster: the read failed
  // (or paused offline) while page 1 stays on screen. The FreshnessNote
  // timestamp line alone offers no operable retry (its action only
  // toggles the timestamp), and pull-to-refresh is a gesture a
  // screen-reader user cannot perform — so the header carries the same
  // PartialNotice the retained empty roster gets in `listEmpty` (the
  // workspaces precedent).
  // The not-visible exclusion is only the genuine personal verdict when
  // nothing is retained: over a loaded roster a later not-visible refetch
  // (org dissolved, key re-scoped server-side — no epoch change) must
  // still surface the PartialNotice + Retry instead of presenting the
  // retained roster as current behind a lone FreshnessNote line.
  const retainedRefreshFailed = Boolean(
    queryHasData && apiError && !(isNotVisible && members.length === 0)
  );
  const showRetainedRefreshNotice = retainedRefreshFailed || isPausedOfflineRefresh;
  const refreshRetryAfterUntil = apiError?.retryAfterUntil;

  const listHeader = useMemo(
    () => (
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
              <PartialNotice
                failedCount={1}
                phrase={
                  isPausedOfflineRefresh && !retainedRefreshFailed
                    ? "You're offline — showing the last member list we loaded. It may be out of date."
                    : "Couldn't refresh the member list"
                }
                onRetry={refreshMembers}
                retryAccessibilityLabel="Retry member list"
                busy={queryIsFetching}
                paused={queryFetchStatus === 'paused' || !online}
                // The server-named wait gates this retry itself (counted
                // down by the notice, retiring without a parent re-render)
                // and the pull/web refresh below via `refreshDisabledUntil`.
                disabledUntil={retainedRefreshFailed ? refreshRetryAfterUntil : undefined}
                // `alert={false}` (the Usage precedent): the FreshnessNote
                // directly above flips to its danger/offline line in the
                // same commit and announces politely (with the timestamp);
                // an assertive alert here double-spoke the same failure —
                // on web as a second live region, natively as a second
                // transition announcement that could cut the first off.
                alert={false}
              />
            ) : null}

            {hasShortfall && !filtering && totalCount !== null ? (
              <Notice
                tone="info"
                title={`Showing ${formatInteger(members.length)} of ${formatInteger(totalCount)} members`}
                body={`OpenRouter pages this roster and this screen reads one page per refresh, so ${formatInteger(shortfall)} ${shortfall === 1 ? 'member is' : 'members are'} not listed here. The counts above are of those shown. Tap Load more members below to keep listing them.`}
              />
            ) : null}

            {totalUnproven && !filtering ? (
              <Notice
                tone="info"
                title={`Showing ${formatInteger(members.length)} loaded ${
                  members.length === 1 ? 'member' : 'members'
                }`}
                body="OpenRouter did not report a total for this roster, so more members may exist beyond those loaded. The counts above are of those loaded. Tap Load more members below to keep listing them."
              />
            ) : null}
          </View>
        ) : null}
      </View>
    ),
    [
      showIntro,
      showHeaderStats,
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
      queryFetchStatus,
      online,
      refreshRetryAfterUntil,
    ]
  );

  const listEmpty = useMemo(() => {
    if (isOfflinePending(queryIsPending, queryFetchStatus, online)) {
      return (
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={refreshMembers}
          busy={queryIsFetching}
          paused={queryFetchStatus === 'paused' || !online}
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
          paused={queryFetchStatus === 'paused' || !online}
        />
      );
    }
    if (isPersonalAccount) {
      return (
        <View style={{ gap: theme.spacing.md }}>
          {isPausedOfflineRefresh ? (
            <PartialNotice
              failedCount={1}
              phrase="You're offline — showing the last member list we loaded. It may be out of date."
              onRetry={refreshMembers}
              retryAccessibilityLabel="Retry member list"
              busy={queryIsFetching}
              paused={queryFetchStatus === 'paused' || !online}
            />
          ) : queryHasData && apiError && !isNotVisible ? (
            <PartialNotice
              failedCount={1}
              phrase="Couldn't refresh the member list"
              onRetry={refreshMembers}
              retryAccessibilityLabel="Retry member list"
              busy={queryIsFetching}
              paused={queryFetchStatus === 'paused' || !online}
              disabledUntil={apiError.retryAfterUntil}
              announceOnMount
            />
          ) : null}
          <EmptyState
            title="Personal account"
            body="This account has no organization members. Nothing is broken."
            action={
              <Button
                label="Check again"
                variant="secondary"
                loading={queryIsFetching}
                disabled={queryFetchStatus === 'paused' || !online}
                accessibilityHint={
                  queryFetchStatus === 'paused' || !online ? 'Unavailable while offline' : undefined
                }
                onPress={refreshMembers}
              />
            }
          />
        </View>
      );
    }
    if (queryHasData && members.length === 0 && totalCount !== null && totalCount > 0) {
      // Empty first page, positive server total: not a personal account (see
      // `isPersonalAccount`). Load more offsets from the raw page-1 length
      // (the workspaces precedent), which is the escape this state exists to
      // offer; once an empty page latches exhausted the button is replaced
      // by the honest terminal line instead of a press that cannot help.
      return (
        <View style={{ gap: theme.spacing.md }}>
          {/* Mirror of the personal branch's retained notices above: this
              branch has no header (an empty retained roster shows no stats,
              so the header PartialNotice never renders), and without its
              own notice a failed/paused page-1 refetch left the shortfall
              copy asserting stale emptiness as current server truth with
              no page-1 retry — only Load-more (offset 0, first page again)
              implicitly retried. */}
          {isPausedOfflineRefresh ? (
            <PartialNotice
              failedCount={1}
              phrase="You're offline — showing the last member list we loaded. It may be out of date."
              onRetry={refreshMembers}
              retryAccessibilityLabel="Retry member list"
              busy={queryIsFetching}
              paused={queryFetchStatus === 'paused' || !online}
            />
          ) : queryHasData && apiError && !isNotVisible ? (
            <PartialNotice
              failedCount={1}
              phrase="Couldn't refresh the member list"
              onRetry={refreshMembers}
              retryAccessibilityLabel="Retry member list"
              busy={queryIsFetching}
              paused={queryFetchStatus === 'paused' || !online}
              disabledUntil={apiError.retryAfterUntil}
              announceOnMount
            />
          ) : null}
          {loadMoreError ? (
            <ErrorState
              error={loadMoreError}
              compact
              onRetry={() => void loadMoreMembers()}
              busy={loadingMore}
              paused={queryFetchStatus === 'paused' || !online}
            />
          ) : null}
          <EmptyState
            title="No members listed yet"
            body={`OpenRouter reports ${formatInteger(totalCount)} ${totalCount === 1 ? 'member' : 'members'} for this organization, but the page loaded here came back empty.${
              loadMoreStalled
                ? ' Pull to refresh to reconcile the list.'
                : loadMoreExhausted
                  ? ''
                  : ' Load more members to list them.'
            }`}
            action={
              loadMoreStalled ? (
                <View style={{ gap: theme.spacing.sm }}>
                  <Text variant="caption" tone="tertiary">
                    OpenRouter returned no rows for the next page but reports more members. Pull to
                    refresh to reconcile the list.
                  </Text>
                  <Button
                    label="Refresh list"
                    variant="secondary"
                    loading={queryIsFetching}
                    onPress={refreshMembers}
                    accessibilityHint="Pull to refresh to reconcile the list."
                  />
                </View>
              ) : loadMoreExhausted ? (
                <Text variant="caption" tone="tertiary">
                  OpenRouter returned no further members.
                </Text>
              ) : (
                <Button
                  label="Load more members"
                  variant="secondary"
                  loading={loadingMore}
                  disabled={loadingMore || !online}
                  onPress={() => void loadMoreMembers()}
                  accessibilityHint={
                    !online
                      ? 'Unavailable while offline'
                      : 'Fetches the next page of members from OpenRouter'
                  }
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
          {/* The Load-more failure surfaces beside the button that produced
              it (the empty page above): in the footer it sat below the fold,
              unannounced, while this button silently returned to idle. */}
          {loadMoreError ? (
            <ErrorState
              error={loadMoreError}
              compact
              onRetry={() => void loadMoreMembers()}
              busy={loadingMore}
              paused={queryFetchStatus === 'paused' || !online}
            />
          ) : null}
          <EmptyState
            compact
            title={`No members match “${deferredSearch.trim()}”`}
            body={
              // Stalled: the action area below drops Load more for the
              // Refresh remedy, so the body must not still prescribe the
              // load-more that would stall again (the empty-page branch
              // above already branches this way). Prescribe the refresh
              // that is actually on screen.
              loadMoreStalled
                ? `Search checks the name each member is listed under and their email address, among the ${formatInteger(members.length)} ${
                    members.length === 1 ? 'member' : 'members'
                  } ${hasShortfall ? 'shown' : 'loaded'} here.${
                    hasShortfall
                      ? ` ${formatInteger(shortfall)} more ${shortfall === 1 ? 'is' : 'are'} not loaded yet.`
                      : ''
                  } Pull to refresh to reconcile the list.`
                : hasShortfall
                  ? `Search checks the name each member is listed under and their email address, among the ${formatInteger(members.length)} ${
                      members.length === 1 ? 'member' : 'members'
                    } shown here. ${formatInteger(shortfall)} more ${shortfall === 1 ? 'is' : 'are'} not loaded yet — load more members to search the rest of the roster.`
                  : totalUnproven
                    ? `Search checks the name each member is listed under and their email address, among the ${formatInteger(members.length)} ${
                        members.length === 1 ? 'member' : 'members'
                      } loaded here. Load more members to search any beyond those loaded.`
                    : 'Search checks the name each member is listed under and their email address.'
            }
            action={
              <View style={styles.emptyActions}>
                {loadMoreStalled ? (
                  <>
                    <Text variant="caption" tone="tertiary">
                      OpenRouter returned no rows for the next page but reports more members. Pull
                      to refresh to reconcile the list.
                    </Text>
                    <Button
                      label="Refresh list"
                      variant="secondary"
                      loading={queryIsFetching}
                      onPress={refreshMembers}
                      accessibilityHint="Pull to refresh to reconcile the list."
                    />
                  </>
                ) : countsQualified && !loadMoreExhausted ? (
                  <Button
                    label="Load more members"
                    variant="secondary"
                    loading={loadingMore}
                    disabled={loadingMore || !online}
                    onPress={() => void loadMoreMembers()}
                    accessibilityHint={
                      !online
                        ? 'Unavailable while offline'
                        : 'Fetches the next page of members from OpenRouter'
                    }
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
          {/* Known shortfall, or no reported total to prove completeness:
              either way Load more is the discovery path (an empty page then
              latches exhausted and the terminal line below replaces it). */}
          {hasShortfall || totalCount === null ? (
            <View style={{ gap: theme.spacing.sm }}>
              {/* Under a zero-match search the error renders in the empty
                  state beside its button (mirroring that button's
                  suppression below), not down here below the fold. */}
              {loadMoreError && !zeroMatch ? (
                <ErrorState
                  error={loadMoreError}
                  compact
                  onRetry={() => void loadMoreMembers()}
                  busy={loadingMore}
                  paused={queryFetchStatus === 'paused' || !online}
                />
              ) : null}
              {/* The stall branch is suppressed under a zero-match search
                  for the same reason Load more is below: the empty state
                  offers the Refresh-list remedy there, and two identical
                  buttons (one below the fold) would duplicate it. */}
              {loadMoreStalled && !zeroMatch ? (
                <View style={{ gap: theme.spacing.sm }}>
                  <Text variant="caption" tone="tertiary">
                    OpenRouter returned no rows for the next page but reports more members. Pull to
                    refresh to reconcile the list.
                  </Text>
                  <Button
                    label="Refresh list"
                    variant="secondary"
                    block
                    loading={queryIsFetching}
                    onPress={refreshMembers}
                    accessibilityHint="Pull to refresh to reconcile the list."
                  />
                </View>
              ) : !loadMoreExhausted ? (
                // While a zero-match search is on screen the empty state
                // itself offers Load more (it is the explanatory surface);
                // repeating the button in the footer would duplicate it.
                zeroMatch ? null : (
                  <Button
                    label="Load more members"
                    variant="secondary"
                    block
                    loading={loadingMore}
                    disabled={loadingMore || !online}
                    onPress={() => void loadMoreMembers()}
                    accessibilityHint={
                      !online
                        ? 'Unavailable while offline'
                        : 'Fetches the next page of members from OpenRouter'
                    }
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
      queryFetchStatus,
      online,
    ]
  );

  const refreshControl = useMemo(
    () => <MembersRefreshControl refreshing={listRefreshing} onRefresh={refreshMembers} />,
    [listRefreshing, refreshMembers]
  );

  // Credential gates. A settled `checking` + retained error (first probe
  // transport-failed, no persisted profile) renders the retryable error,
  // never a perpetual skeleton: the pending selector includes settled
  // checking+error, so this branch must precede the pending skeleton
  // branch below or the skeleton would win. `checking` *with* a profile
  // (a replacement key being verified over the old one) still has no
  // verdict, so it keeps the skeleton rather than flashing the definitive
  // disconnected-headline state; that copy is only for the settled
  // disconnected/invalid statuses.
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
      {/* Search is pinned above the list, outside it (keys.tsx precedent:
          "inside list header they scroll away"). Below the fold on a small
          phone, the header's intro/stats/notice pushed it out of reach over
          a large roster, and with no list ref a search typed deep in the
          list stranded the viewport at the bottom of the shrunken results.
          The settled-term effect above scrolls back to the top instead. */}
      {showSearch ? (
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
            // Fragments of other people's email addresses are the most
            // PII-dense typing in the app: `autoComplete="off"` keeps the
            // OS/browser from offering them back as autofill/form-history
            // (the connect key field's load-bearing precedent).
            autoComplete="off"
            returnKeyType="search"
            onSubmitEditing={scrollToTop}
            onClear={clearSearch}
            clearAccessibilityLabel="Clear search"
            testID="members-search"
          />
          {/* Reserved slot (the `PreviousWindowNote` precedent): always
              mounted at the reserved height (`matchCountSlotHeight` — one
              line when the longest possible match line fits on one, two
              when it wraps), empty and hidden from assistive technology
              while no search is applied, so the settled match line
              appearing a commit after the first keystroke no longer
              shoves the roster down mid-typing. */}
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
        // The pinned block above (not this scroll view) clears the top
        // inset, so UIKit must not pad the list again (Models precedent).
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
 * The privacy note is a real part of this screen, not fine print: it is the
 * only place in the app that shows a list of other people's email addresses,
 * and the user is entitled to know where they came from and that the app did
 * not gather them. Kept to two sentences so the provenance is stated without
 * the note becoming a second screen of prose under the roster.
 *
 * The retention claim is the narrow true one: the roster is held only in
 * memory while the screen/session lives (React Query cache, the picker cache
 * and this screen's own state) — it is never written to disk, which is the
 * part the persister's bucket list enforces. "Not stored" overstated that.
 *
 * Rendered at `base` with a border (the member cards / `Notice`), not
 * borderless `sunken`: a sunken fill on the page ground is a ~1.0:1 boundary
 * in both themes, so the provenance note for other people's addresses read
 * as loose prose instead of a distinct panel.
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
  // Pinned search block: same 640 cap and horizontal padding as the list
  // content so the field aligns with the roster cards below it.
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
  // 8pt separator + 12pt top margin = 20 above a role header, against the
  // header's 8pt bottom margin + 8pt separator = 16 below it (see
  // `renderRosterItem`).
  roleHeader: { marginTop: Spacing.md },
  rowCard: { overflow: 'hidden' },
  // MembersSkeleton rows mirror the loaded Surface + ListRow geometry.
  skeletonRow: { flexDirection: 'row', alignItems: 'center', minHeight: 56 },
  skeletonText: { flex: 1 },
  statRow: { flexDirection: 'row', gap: Spacing.md },
  // Two stats on a 320pt phone would otherwise collide; each takes half the
  // width and the `Stat` on the right shrinks its own value to fit.
  statCell: { flex: 1, minWidth: 0 },
  noteHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
});
