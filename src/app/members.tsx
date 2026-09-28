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
 *     A personal account with no organization returns an empty array, and an
 *     empty array is a *normal* result here, not a failure — the empty state
 *     says exactly that instead of looking like something broke.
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
 */

import { Stack, useRouter } from 'expo-router';
import React, { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';

import { Icon } from '../components/ui/Icon';
import {
  Avatar,
  Button,
  EmptyState,
  ErrorState,
  GatedState,
  ListRow,
  Screen,
  Section,
  SectionHeader,
  SkeletonList,
  Stat,
  Surface,
  Text,
} from '../components/ui';
import { toApiError } from '../lib/api/errors';
import type { OrganizationMember } from '../lib/api/schemas';
import { formatLastUpdated } from '../lib/format/dates';
import { formatInteger } from '../lib/format/numbers';
import { useOrganizationMembers } from '../hooks/queries';
import { useCan, useCredentialTier, useIsConnected } from '../state/credential';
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
 * the screen renders as one flat section — a heading repeated over a list that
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

/* --------------------------------------------------------------- screen -- */

export default function MembersScreen() {
  const theme = useTheme();
  const router = useRouter();

  const connected = useIsConnected();
  const canReadMembers = useCan('organization.members');
  const tier = useCredentialTier();
  const query = useOrganizationMembers(tier, canReadMembers);

  const members = useMemo<OrganizationMember[]>(() => query.data ?? [], [query.data]);
  const groups = useMemo(() => groupByRole(members), [members]);
  const grouped = groups.length > 1;

  // "Three members, one of whom has no role on the record" is a different
  // fact from "three members, all the same role", so the unreported ones are
  // counted rather than dropped.
  const rolesReported = members.filter((member) => Boolean(member.role?.trim())).length;

  if (!connected) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={{ title: 'Members' }} />
        <EmptyState
          title="No account connected"
          body="Connect an OpenRouter Management key to see the members of the organization it belongs to."
          action={<Button label="Connect a key" block onPress={() => router.push('/connect')} />}
        />
      </Screen>
    );
  }

  if (!canReadMembers) {
    return (
      <Screen testID="members-screen">
        <Stack.Screen options={{ title: 'Members' }} />
        <GatedState
          capability="organization.members"
          onRequestManagementKey={() => router.push('/connect')}
        />
      </Screen>
    );
  }

  return (
    <Screen
      testID="members-screen"
      onRefresh={() => void query.refetch()}
      refreshing={query.isFetching && !query.isLoading}
    >
      <Stack.Screen options={{ title: 'Members' }} />

      <Text variant="callout" tone="secondary">
        The roster of the OpenRouter organization that owns the Management key this app is connected
        with. A personal account with no organization has no members, and an empty list here is a
        normal result.
      </Text>

      {query.isLoading ? (
        <Section>
          <SkeletonList rows={6} />
        </Section>
      ) : null}

      {query.isError ? (
        <ErrorState error={toApiError(query.error)} onRetry={() => void query.refetch()} />
      ) : null}

      {query.isSuccess && members.length === 0 ? (
        <EmptyState
          title="No organization members"
          body="The Management key in this app belongs to a personal account, or to an organization with no members on this response. Nothing is broken — an account without an organization returns an empty list, which is exactly what this is."
          action={
            <Button label="Check again" variant="secondary" onPress={() => void query.refetch()} />
          }
        />
      ) : null}

      {query.isSuccess && members.length > 0 ? (
        <Section>
          <Surface level="base" padding={theme.spacing.lg}>
            <View style={styles.statRow}>
              <Stat
                label="Members"
                value={formatInteger(members.length)}
                detail="In the response OpenRouter returned"
                style={styles.statCell}
              />
              <Stat
                label="With a role"
                value={formatInteger(rolesReported)}
                detail={
                  rolesReported === members.length
                    ? 'Every member carries one'
                    : `${formatInteger(members.length - rolesReported)} with no role on the record`
                }
                style={styles.statCell}
              />
            </View>

            <Text variant="micro" tone="tertiary" style={{ marginTop: theme.spacing.lg }}>
              {formatLastUpdated(query.dataUpdatedAt)}
            </Text>
            <Text variant="micro" tone="tertiary" style={{ marginTop: theme.spacing.xxs }}>
              The app asks for this roster in one request and does not page it, so the count above
              is exactly what GET /api/v1/organization/members returned.
            </Text>
          </Surface>

          {/* One group renders as one flat section; a single role repeated as
              the title above every row would be a heading over itself, so the
              flat case is titled plainly. */}
          {groups.map((group) => (
            <Section key={group.key || 'unreported'}>
              <SectionHeader
                title={grouped ? group.label : 'Members'}
                action={
                  <Text variant="micro" tone="tertiary" tabular>
                    {formatInteger(group.members.length)}
                  </Text>
                }
              />
              <Surface level="base" bordered style={styles.list}>
                {group.members.map((member, index) => (
                  <MemberRow
                    key={member.id ?? `${group.key || 'unreported'}-${index}`}
                    member={member}
                  />
                ))}
              </Surface>
            </Section>
          ))}
        </Section>
      ) : null}

      <PrivacyNote />
    </Screen>
  );
}

/* ---------------------------------------------------------- privacy note -- */

/**
 * The privacy note is a real part of this screen, not fine print: it is the
 * only place in the app that shows a list of other people's email addresses,
 * and the user is entitled to know where they came from and that the app did
 * not gather them.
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
        This is the membership list of your OpenRouter organization, read straight from OpenRouter.
        This app did not collect, store or share it, and it is not kept on the device once the
        response is gone. Members are added and removed in OpenRouter — there is no way to change
        membership from here.
      </Text>
    </Surface>
  );
}

/* ---------------------------------------------------------------- styles -- */

const styles = StyleSheet.create({
  statRow: { flexDirection: 'row', gap: 12 },
  // Two stats on a 320pt phone would otherwise collide; each takes half the
  // width and the `Stat` on the right shrinks its own value to fit.
  statCell: { flex: 1, minWidth: 0 },
  list: { overflow: 'hidden' },
  noteHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
});
