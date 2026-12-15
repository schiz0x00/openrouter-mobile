/**
 * Members screen: personal-account empty state vs genuine errors, roster
 * grouping/search, honest paging counts, credential gates, load-more
 * latches/notices, and the pinned search/match-count slot.
 */

import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import { AccessibilityInfo, Dimensions, Platform, StyleSheet, Text as RNText } from 'react-native';

import MembersScreen, {
  freshMembersAfter,
  memberIdentityKey,
  memberName,
  mergeMemberPages,
  reservedMatchCountLines,
  useMembersWindowWidth,
} from '../members';
import { ApiError } from '../../lib/api/errors';
import type { OrganizationMember } from '../../lib/api/schemas';
import { queryKeys } from '../../hooks/queryKeys';
import { useCredentialStore } from '../../state/credential';
import { themes, TypeScale } from '../../theme/tokens';
import {
  givenApi,
  givenApiFailure,
  harnessQueryClients,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  setIsFocused,
  waitFor,
} from '../../testing/screen';

function makeMember(overrides: Partial<OrganizationMember> = {}): OrganizationMember {
  return {
    id: 'm1',
    first_name: 'Alice',
    last_name: 'Example',
    email: 'alice@example.com',
    role: 'admin',
    ...overrides,
  };
}

const ALICE = makeMember({ id: 'm-alice' });
const BOB = makeMember({
  id: 'm-bob',
  first_name: 'Bob',
  last_name: 'Example',
  email: 'bob@example.com',
  role: 'member',
});
const CAROL = makeMember({
  id: 'm-carol',
  first_name: 'Carol',
  last_name: 'Example',
  email: 'carol@example.com',
  role: 'admin',
});
const DAVE_NO_ROLE = makeMember({
  id: 'm-dave',
  first_name: 'Dave',
  last_name: 'Example',
  email: 'dave@example.com',
  role: null,
});

const FRANK_B = makeMember({
  id: 'm-frank-b',
  first_name: 'Frank',
  last_name: 'Bee',
  email: 'frank@b.example.com',
  role: 'admin',
});

function givenRoster(members: OrganizationMember[], totalCount: number | null) {
  givenApi({ fetchOrganizationMembers: { data: members, totalCount } });
}

interface TestNode {
  type: unknown;
  props: Record<string, unknown>;
  parent: unknown;
}

/** Ancestors of a rendered node, nearest first (test-instance parent chain). */
function ancestorsOf(node: { parent: unknown }): TestNode[] {
  const chain: TestNode[] = [];
  let current = node.parent as TestNode | null;
  while (current) {
    chain.push(current);
    current = current.parent as TestNode | null;
  }
  return chain;
}

/**
 * Ancestor accessibility roles (ErrorState's `alert` sits on a non-stop
 * container, so getByRole cannot see it).
 */
function ancestorRoles(node: { parent: unknown }): unknown[] {
  return ancestorsOf(node).map((ancestor) => ancestor.props.accessibilityRole);
}

type HostNode = { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };

/** All descendant string leaves of a host node, in tree order. */
function subtreeText(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (!node || typeof node !== 'object') return [];
  const children = (node as HostNode).children;
  return (Array.isArray(children) ? children : []).flatMap(subtreeText);
}

/**
 * Deepest host node with this exact text + accessibilityState (button host
 * state pins: disabled/busy are host-observable, composite props are not).
 */
function hostWithTextAndState(
  root: unknown,
  text: string
): { props: Record<string, unknown> } | undefined {
  let best: { props: Record<string, unknown> } | undefined;
  let bestLength = Number.POSITIVE_INFINITY;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const current = node as HostNode;
    const texts = subtreeText(current);
    const joined = texts.join(' ');
    if (
      texts.includes(text) &&
      current.props?.accessibilityState !== undefined &&
      joined.length < bestLength
    ) {
      best = current as { props: Record<string, unknown> };
      bestLength = joined.length;
    }
    (Array.isArray(current.children) ? current.children : []).forEach(walk);
  };
  walk(root);
  return best;
}

function hasBorderedAncestor(node: { parent: unknown }): boolean {
  return ancestorsOf(node).some((ancestor) => {
    const flat = StyleSheet.flatten(ancestor.props.style as never) as
      Record<string, unknown> | undefined;
    return flat != null && typeof flat.borderWidth === 'number' && flat.borderWidth > 0;
  });
}

function stateAncestor(node: { parent: unknown }): TestNode | undefined {
  return ancestorsOf(node).find((ancestor) => ancestor.props.accessibilityState != null);
}

function mockMembers() {
  return mockedOpenrouter.fetchOrganizationMembers as jest.Mock;
}

function memberFetchOffsets(): (number | undefined)[] {
  return mockMembers().mock.calls.map(
    (call) => (call[0] as { offset?: number } | undefined)?.offset
  );
}

function pressPullRefresh(result: Awaited<ReturnType<typeof renderScreen>>) {
  const refreshControl = result.getByTestId('members-list').props.refreshControl as {
    props: { onRefresh: () => void };
  };
  return act(async () => {
    refreshControl.props.onRefresh();
  });
}

async function swapToAccountB() {
  await act(async () => {
    useCredentialStore.setState({
      epoch: 2,
      profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_2' },
    });
  });
}

function spyOnAnnouncements() {
  return jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
}

beforeEach(() => {
  resetApi();
  givenRoster([], 0);
});

describe('memberName fallback chain', () => {
  it('joins first and last name, trimmed', () => {
    expect(memberName(makeMember())).toBe('Alice Example');
    expect(memberName(makeMember({ first_name: '  Alice ', last_name: ' Example  ' }))).toBe(
      'Alice Example'
    );
  });

  it('uses whichever single name part is present', () => {
    expect(memberName(makeMember({ last_name: null }))).toBe('Alice');
    expect(memberName(makeMember({ first_name: null }))).toBe('Example');
  });

  it('falls back to the email local part, then to a neutral label', () => {
    expect(
      memberName(makeMember({ first_name: null, last_name: null, email: 'jane.doe@example.com' }))
    ).toBe('jane.doe');
    expect(memberName(makeMember({ first_name: ' ', last_name: null, email: null }))).toBe(
      'Member'
    );
    expect(memberName(makeMember({ first_name: null, last_name: null, email: '  ' }))).toBe(
      'Member'
    );
  });
});

describe('a personal account with no organization', () => {
  it('renders the neutral empty state for a successful empty roster', async () => {
    givenRoster([], 0);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy());
    expect(
      result.getByText('This account has no organization members. Nothing is broken.')
    ).toBeTruthy();
    expect(ancestorRoles(result.getByText('Personal account'))).not.toContain('alert');
    expect(result.queryByText(/not visible to this key/)).toBeNull();
    expect(result.queryByText(/no longer exists/)).toBeNull();
    expect(result.getByText('Check again')).toBeTruthy();
  });

  it('renders the same neutral state for the not-visible API error', async () => {
    givenApiFailure(
      'fetchOrganizationMembers',
      new ApiError({
        kind: 'not_found',
        status: 404,
        message: 'That resource no longer exists or is not visible to this key.',
      })
    );
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy());
    expect(
      result.getByText('This account has no organization members. Nothing is broken.')
    ).toBeTruthy();
    expect(ancestorRoles(result.getByText('Personal account'))).not.toContain('alert');
    // The server's not-visible sentence must not become the headline: that is
    // the red catastrophe this mapping exists to replace.
    expect(result.queryByText(/no longer exists/)).toBeNull();
    expect(result.queryByText('Try again')).toBeNull();
  });
});

describe('a genuine load failure', () => {
  it('renders ErrorState with a retry for a 5xx, and the retry refetches', async () => {
    givenApiFailure(
      'fetchOrganizationMembers',
      new ApiError({
        kind: 'server',
        status: 500,
        message: 'OpenRouter returned a server error.',
      })
    );
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(ancestorRoles(result.getByText('OpenRouter returned a server error.'))).toContain(
      'alert'
    );
    expect(result.queryByText('Personal account')).toBeNull();

    const callsBefore = mockedOpenrouter.fetchOrganizationMembers.mock.calls.length;
    await fireEvent.press(result.getByText('Try again'));
    await waitFor(() =>
      expect(mockedOpenrouter.fetchOrganizationMembers.mock.calls.length).toBeGreaterThan(
        callsBefore
      )
    );
  });
});

describe('the roster list', () => {
  it('renders rows in a FlatList and pull-to-refresh refetches', async () => {
    givenRoster([ALICE, CAROL], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy());
    const list = result.getByTestId('members-list');
    expect(result.getByTestId('members-screen').type).toBe('View');
    expect(list.type).toBe('RCTScrollView');
    expect(result.getByText('Carol Example')).toBeTruthy();
    const callsBefore = mockedOpenrouter.fetchOrganizationMembers.mock.calls.length;
    await pressPullRefresh(result);
    await waitFor(() =>
      expect(mockedOpenrouter.fetchOrganizationMembers.mock.calls.length).toBeGreaterThan(
        callsBefore
      )
    );
  });

  it('renders a role header per role when members carry several roles', async () => {
    givenRoster([ALICE, BOB, CAROL, DAVE_NO_ROLE], 4);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy());
    expect(result.getAllByText('Admin')).toHaveLength(1);
    expect(result.getAllByText('Member')).toHaveLength(1);
    expect(result.getAllByText('Role not reported')).toHaveLength(1);
    expect(result.getByLabelText('Admin, 2 members')).toBeTruthy();
    expect(result.getByLabelText('Member, 1 member')).toBeTruthy();
    expect(result.getByLabelText('Role not reported, 1 member')).toBeTruthy();
    expect(result.getByText('With a role')).toBeTruthy();
    expect(result.getByText('3')).toBeTruthy();
  });

  it('renders one flat list with no role header over a single role', async () => {
    givenRoster([ALICE, CAROL], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.getAllByText('Admin')).toHaveLength(2);
  });

  it('never leaves a nameless member blank', async () => {
    const emailOnly = makeMember({
      id: 'm-jane',
      first_name: null,
      last_name: null,
      email: 'jane.doe@example.com',
      role: 'admin',
    });
    const nameless = makeMember({
      id: 'm-anon',
      first_name: null,
      last_name: null,
      email: null,
      role: 'admin',
    });
    givenRoster([emailOnly, nameless], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('jane.doe')).toBeTruthy());
    expect(result.getByText('Member')).toBeTruthy();
    expect(result.getByText('Email not reported')).toBeTruthy();
  });

  it('counts members with no role on the record instead of dropping them', async () => {
    givenRoster([ALICE, DAVE_NO_ROLE], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Dave Example')).toBeTruthy());
    expect(result.getByText('1 with no role on the record')).toBeTruthy();
  });
});

describe('roster search', () => {
  it('filters by the name a row shows, and clearing restores the roster', async () => {
    givenRoster([ALICE, BOB], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy());
    await fireEvent.changeText(result.getByTestId('members-search'), 'ali');
    await waitFor(() => expect(result.queryByText('Bob Example')).toBeNull());
    expect(result.getByText('Alice Example')).toBeTruthy();

    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy());
    expect(result.queryByText('Alice Example')).toBeNull();
    // A search that matches nothing is a filter result, not a personal
    // account — the two empty states must not be conflated.
    expect(result.queryByText('Personal account')).toBeNull();

    await fireEvent.press(result.getByText('Clear search'));
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy());
  });

  it('finds a nameless member by the email local part they are listed under', async () => {
    const emailOnly = makeMember({
      id: 'm-jane',
      first_name: null,
      last_name: null,
      email: 'jane.doe@example.com',
      role: 'admin',
    });
    givenRoster([ALICE, emailOnly], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('jane.doe')).toBeTruthy());
    await fireEvent.changeText(result.getByTestId('members-search'), 'jane');
    await waitFor(() => expect(result.queryByText('Alice Example')).toBeNull());
    expect(result.getByText('jane.doe')).toBeTruthy();
  });
});

describe('header counts against the reported total', () => {
  it('shows a shortfall notice and labels counts of those shown when the page is short', async () => {
    givenRoster([ALICE, DAVE_NO_ROLE], 40);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Showing 2 of 40 members')).toBeTruthy());
    expect(result.getByText(/not listed here/)).toBeTruthy();
    expect(result.getAllByText(/of those shown/).length).toBeGreaterThanOrEqual(2);
    expect(result.getByText('Members shown')).toBeTruthy();
    expect(result.getByText('of 40 total')).toBeTruthy();
    expect(result.getByText(/with no role on the record · of those shown/)).toBeTruthy();
    // The notice names the actual remedy (the footer button), not the
    // pull-refresh that only re-reads page 1.
    expect(result.getByText(/Tap Load more members below to keep listing them/)).toBeTruthy();
  });

  it('asserts no shortfall when the page is the whole roster', async () => {
    givenRoster([ALICE, CAROL], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.queryByText(/Showing .* of .* members/)).toBeNull();
    expect(result.queryByText('Members shown')).toBeNull();
    expect(result.getByText('Members')).toBeTruthy();
    // The complete-roster detail states the proven total, not filler copy.
    const membersDetail = result.getByText('of 2 total');
    expect(membersDetail).toBeTruthy();
    // Six detail lines: at 2.0x Dynamic Type the longest qualifier detail
    // needs five lines in a 142dp cell and must not ellipsize its tail.
    expect(membersDetail.props.numberOfLines).toBe(6);
    expect(result.queryByText(/In the response OpenRouter returned/)).toBeNull();
  });

  it('never asserts a total the route did not report, and qualifies to loaded', async () => {
    givenRoster([ALICE, CAROL], null);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    // No known-total shortfall framing…
    expect(result.queryByText(/Showing .* of .* members/)).toBeNull();
    expect(result.queryByText(/of \d+ total/)).toBeNull();
    // …but a page with no reported total may be server-capped, so counts
    // are qualified to those loaded and Load more is the discovery path.
    expect(result.getByText('Members shown')).toBeTruthy();
    expect(result.getByText('2 loaded')).toBeTruthy();
    expect(result.getByText('Every member loaded carries one')).toBeTruthy();
    expect(result.getByText(/Showing 2 loaded members/)).toBeTruthy();
    expect(result.getByText('Load more members')).toBeTruthy();
  });

  it('drops the loaded qualification once an empty page proves the end', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number; limit?: number }) =>
      params?.limit === 100
        ? { data: [], totalCount: null }
        : { data: [ALICE, CAROL], totalCount: null }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned no further members.')).toBeTruthy()
    );
    expect(result.queryByText('Load more members')).toBeNull();
    expect(result.getByText('Members')).toBeTruthy();
    expect(result.getByText('Every member carries one')).toBeTruthy();
    expect(result.queryByText(/Showing 2 loaded members/)).toBeNull();
    // Completeness proven by the empty page (null total): the detail says
    // everything loaded is shown, rather than filler copy.
    expect(result.getByText('All loaded')).toBeTruthy();
    expect(result.queryByText(/In the response OpenRouter returned/)).toBeNull();
  });
});

describe('credential gates', () => {
  it('shows the Management gate to a regular key', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />, { tier: 'regular' });

    await waitFor(() => expect(result.getByText('Members need a Management key')).toBeTruthy());
    expect(result.queryByText('Alice Example')).toBeNull();
    expect(result.queryByRole('alert')).toBeNull();
  });

  it('shows the no-account state when disconnected', async () => {
    const result = await renderScreen(<MembersScreen />, { tier: null });

    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    expect(hasBorderedAncestor(result.getByText('No account connected'))).toBe(true);
    // The copy must not presuppose an organization exists (a personal key
    // lands on the personal-account empty state, not org members).
    expect(
      result.getByText(/see members of your organization, if this account has one/)
    ).toBeTruthy();
    expect(result.queryByText('Personal account')).toBeNull();
    // This screen gates on a Management key, so its Connect prompt must say
    // so via the shared `intent` param rather than opening a plain Connect.
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('shows the rejected-key headline and body for an invalid credential, with management-intent Connect', async () => {
    const result = await renderScreen(<MembersScreen />);
    await act(async () => {
      useCredentialStore.setState({
        status: 'invalid',
        profile: null,
        hydrated: true,
        error: null,
      });
    });

    await waitFor(() => expect(result.getByText('That key was rejected')).toBeTruthy());
    expect(
      result.getByText(
        'OpenRouter did not accept the stored key. Connect a different Management key to see members.'
      )
    ).toBeTruthy();
    expect(result.queryByText('No account connected')).toBeNull();
    expect(result.queryByText('Personal account')).toBeNull();
    // This screen gates on a Management key, so its Connect prompt must carry
    // the management intent, exactly as the disconnected case does.
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('pushes Connect only once on a double press', async () => {
    const result = await renderScreen(<MembersScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await fireEvent.press(result.getByText('Connect a key'));
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('re-arms Connect after blur→refocus, so coming back from /connect can push again', async () => {
    const result = await renderScreen(<MembersScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await fireEvent.press(result.getByText('Connect a key'));
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    setIsFocused(false);
    try {
      onlineManager.setOnline(false);
      await act(async () => {});
      setIsFocused(true);
      onlineManager.setOnline(true);
      await act(async () => {});
      await fireEvent.press(result.getByText('Connect a key'));
      expect(routerMock.push).toHaveBeenCalledTimes(2);
      expect(routerMock.push).toHaveBeenLastCalledWith({
        pathname: '/connect',
        params: { intent: 'management' },
      });
    } finally {
      setIsFocused(true);
      onlineManager.setOnline(true);
    }
  });
});

describe('wide-screen width cap', () => {
  it('caps the roster list content at 640, centred', async () => {
    givenRoster([ALICE, CAROL], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy());

    const content = StyleSheet.flatten(
      result.getByTestId('members-list').props.contentContainerStyle as never
    ) as Record<string, unknown>;
    expect(content.maxWidth).toBe(640);
    expect(content.width).toBe('100%');
    expect(content.alignSelf).toBe('center');
  });
});

describe('retained empty roster and offline first load', () => {
  it('keeps the personal-account state when a background refetch fails', async () => {
    givenRoster([], 0);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy());

    mockMembers().mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await pressPullRefresh(result);
    await new Promise((r) => setTimeout(r, 0));
    expect(result.getByText('Personal account')).toBeTruthy();
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
  });

  it('shows the offline error instead of a skeleton when first load is paused', async () => {
    givenRoster([ALICE], 1);
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<MembersScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.queryByText('Alice Example')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('load more paging', () => {
  it('appends the next page deduped and drops the shortfall when the total is reached', async () => {
    const page1 = [ALICE, BOB];
    const page2 = [BOB, CAROL];
    mockMembers().mockImplementation(async (params: { offset?: number }) =>
      params?.offset === 2 ? { data: page2, totalCount: 3 } : { data: page1, totalCount: 3 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.queryByText('Load more members')).toBeNull();
    expect(result.queryByText(/Showing 2 of 3 members/)).toBeNull();
  });

  it('advances the raw offset past a duplicate-only page instead of exhausting', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (params?.offset === 1) return { data: [ALICE], totalCount: 3 };
      if (params?.offset === 2) return { data: [BOB], totalCount: 3 };
      return { data: [ALICE], totalCount: 3 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());

    // Offset 1 returns only a duplicate of page 1: not exhausted, cursor moves.
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    expect(result.queryByText(/no further members/)).toBeNull();

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy());
    const offsets = memberFetchOffsets();
    expect(offsets).toContain(2);
  });

  it('stalls instead of exhausting when an empty page arrives while the server reports more', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) =>
      params?.offset === 2 ? { data: [], totalCount: 40 } : { data: [ALICE, BOB], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    // Total (40) still exceeds those shown (2): an empty page here is a
    // stall to reconcile via refresh, never a false "no further members".
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy());
    expect(result.queryByText('OpenRouter returned no further members.')).toBeNull();
    expect(result.queryByText('Load more members')).toBeNull();
  });

  it('offsets load-more by raw rows fetched, not the deduped shown count', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (params?.offset === 1) return { data: [CAROL], totalCount: 3 };
      if (params?.offset === 2) return { data: [BOB], totalCount: 3 };
      return { data: [ALICE, { ...ALICE }], totalCount: 3 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy());
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy());
    expect(result.queryByText('Carol Example')).toBeNull();
    const offsets = memberFetchOffsets();
    expect(offsets).toContain(2);
    expect(offsets).not.toContain(1);
  });

  it('discards a load-more page that lands after a pull-refresh', async () => {
    let resolvePage: ((value: unknown) => void) | undefined;
    mockMembers().mockImplementation((params: { offset?: number }) => {
      if (params?.offset === 2) {
        return new Promise((resolve) => {
          resolvePage = resolve;
        });
      }
      return Promise.resolve({ data: [ALICE, BOB], totalCount: 3 });
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());

    await fireEvent.press(result.getByText('Load more members'));
    await pressPullRefresh(result);
    resolvePage?.({ data: [CAROL], totalCount: 3 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // The stale page was discarded, not appended: still 2 of 3 shown.
    expect(result.queryByText('Carol Example')).toBeNull();
    expect(result.getByText('Alice Example')).toBeTruthy();
    expect(result.getByText('Load more members')).toBeTruthy();
  });

  it('re-enables Load more when page 1 changes during the first load-more fetch', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    mockMembers().mockImplementation((params: { offset?: number }) =>
      params?.offset === 2
        ? new Promise((resolve) => {
            deferred.resolve = resolve;
          })
        : Promise.resolve({ data: [ALICE, BOB], totalCount: 3 })
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    const loadMoreState = () =>
      hostWithTextAndState(result.root, 'Load more members')?.props.accessibilityState as
        { disabled?: boolean; busy?: boolean } | undefined;
    await waitFor(() => expect(loadMoreState()).toMatchObject({ disabled: true, busy: true }));

    const client = harnessQueryClients[harnessQueryClients.length - 1];
    if (!client) throw new Error('harness query client missing');
    const epoch = useCredentialStore.getState().epoch;
    await act(async () => {
      // Changed content, so no structural-sharing ref preservation: this is
      // the genuinely-new-page-1 case the anchor reset exists for.
      client.setQueryData(queryKeys.organizationMembers('management', epoch), {
        data: [{ ...ALICE, first_name: 'Alicia' }, BOB],
        totalCount: 3,
      });
    });
    await waitFor(() => expect(loadMoreState()).toMatchObject({ disabled: false, busy: false }));

    // The superseded page is discarded, not appended.
    await act(async () => {
      deferred.resolve?.({ data: [CAROL], totalCount: 3 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.queryByText('Carol Example')).toBeNull();
  });

  it('keeps loaded pages on screen during a slow refresh, discards them only if page 1 advances', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) =>
      params?.offset === 2
        ? { data: [CAROL], totalCount: 3 }
        : { data: [ALICE, BOB], totalCount: 3 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());

    const deferred: { resolve?: (value: unknown) => void } = {};
    mockMembers().mockImplementation((params: { offset?: number }) =>
      params?.offset === 2
        ? Promise.resolve({ data: [CAROL], totalCount: 3 })
        : new Promise((resolve) => {
            deferred.resolve = resolve;
          })
    );
    const list = result.getByTestId('members-list');
    await act(async () => {
      void list.props.refreshControl.props.onRefresh();
      await new Promise((r) => setTimeout(r, 0));
    });
    // Mid-flight: the tail (and the pinned search over it) has not been
    // blanked while the refresh merely runs.
    expect(result.getByText('Carol Example')).toBeTruthy();
    expect(result.getByTestId('members-search')).toBeTruthy();

    await act(async () => {
      // A changed name: a byte-identical page 1 keeps structural sharing's
      // ref and correctly keeps the extras anchored.
      deferred.resolve?.({
        data: [{ ...ALICE, first_name: 'Alicia' }, BOB],
        totalCount: 3,
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    // Page 1 genuinely advanced (new identity): extras are discarded then.
    await waitFor(() => expect(result.queryByText('Carol Example')).toBeNull());
    expect(result.getByText('Alicia Example')).toBeTruthy();
  });

  it('drops page-2 rows when the credential epoch changes (account swap)', async () => {
    let swapped = false;
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (swapped) return { data: [FRANK_B], totalCount: 1 };
      return params?.offset === 2
        ? { data: [CAROL], totalCount: 3 }
        : { data: [ALICE, BOB], totalCount: 3 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    // Account A's page-2 row (`extraMembers`) is now part of the roster.
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.queryByText('Load more members')).toBeNull();

    swapped = true;
    await swapToAccountB();

    await waitFor(() => expect(result.getByText('Frank Bee')).toBeTruthy());
    expect(result.queryByText('Carol Example')).toBeNull();
    expect(result.queryByText('Alice Example')).toBeNull();
    expect(result.queryByText('Bob Example')).toBeNull();
    // Account A's `fetchedTotal` (3) must not invent a shortfall against
    // account B's complete roster of 1.
    expect(result.queryByText(/Showing .* members/)).toBeNull();
    expect(result.queryByText('Load more members')).toBeNull();
  });

  it('clears load-more error state when the credential epoch changes', async () => {
    let swapped = false;
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (swapped) return { data: [FRANK_B], totalCount: 40 };
      if (params?.offset === 2) {
        throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
      }
      return { data: [ALICE, BOB], totalCount: 40 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    swapped = true;
    await swapToAccountB();

    await waitFor(() => expect(result.getByText('Frank Bee')).toBeTruthy());
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
    expect(result.queryByText('OpenRouter returned no further members.')).toBeNull();
    expect(result.getByText('Load more members')).toBeTruthy();
    expect(result.queryByText('Alice Example')).toBeNull();
  });

  it('clears load-more stalled state when the credential epoch changes', async () => {
    let swapped = false;
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (swapped) return { data: [FRANK_B], totalCount: 40 };
      return params?.offset === 2
        ? { data: [], totalCount: 40 }
        : { data: [ALICE, BOB], totalCount: 40 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy());

    swapped = true;
    await swapToAccountB();

    await waitFor(() => expect(result.getByText('Frank Bee')).toBeTruthy());
    expect(result.queryByText('OpenRouter returned no further members.')).toBeNull();
    expect(result.queryByText(/reports more members/)).toBeNull();
    expect(result.getByText('Load more members')).toBeTruthy();
  });

  it('keeps loaded extra pages when a pull-to-refresh fails', async () => {
    let failRefetch = false;
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (params?.offset === 2) return { data: [CAROL], totalCount: 3 };
      if (failRefetch) {
        throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
      }
      return { data: [ALICE, BOB], totalCount: 3 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());

    failRefetch = true;
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByText('Alice Example')).toBeTruthy();
  });
});

describe('web refresh on the scroll={false} branch', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy());
    mockMembers().mockClear();

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchOrganizationMembers).toHaveBeenCalled());
  });
});

describe('member identity without an API id', () => {
  const idLess = (overrides: Partial<OrganizationMember> = {}) =>
    makeMember({ id: null, ...overrides });

  it('includes role, so same name+email with different roles stay distinct', () => {
    const admin = idLess({ role: 'admin' });
    const member = idLess({ role: 'member' });
    expect(memberIdentityKey(admin)).not.toBe(memberIdentityKey(member));
    // Both survive a load-more merge instead of the second collapsing away.
    expect(freshMembersAfter([admin], [admin, member])).toEqual([member]);
  });

  it('dedupes an id-less member promoted from page 2 into page 1 on refetch', () => {
    const promoted = idLess({ first_name: 'Promoted', email: 'p@example.com', role: 'admin' });
    expect(mergeMemberPages([promoted], [promoted])).toHaveLength(1);
    // A second, genuinely distinct copy in the extras still renders.
    expect(mergeMemberPages([promoted], [promoted, promoted])).toHaveLength(2);
  });

  it('keeps distinct all-null id-less rows instead of collapsing them', () => {
    const anon = () => idLess({ first_name: null, last_name: null, email: null, role: null });
    expect(mergeMemberPages([anon(), anon()], [])).toHaveLength(2);
    expect(mergeMemberPages([anon()], [anon()])).toHaveLength(1);
  });

  it('drops duplicate ids within page 1', () => {
    expect(mergeMemberPages([ALICE, { ...ALICE }], [])).toHaveLength(1);
  });
});

describe('pinned search', () => {
  it('pins the search above the list, counts matches, follows the filter in stats, and announces', async () => {
    const spy = spyOnAnnouncements();
    try {
      givenRoster([ALICE, BOB], 2);
      const result = await renderScreen(<MembersScreen />);
      await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy(), { timeout: 3000 });

      // The field lives in the pinned block above the FlatList, not in the
      // scrolling list header it used to scroll away inside.
      const search = result.getByTestId('members-search');
      expect(
        ancestorsOf(search).some((ancestor) => ancestor.props.testID === 'members-pinned-controls')
      ).toBe(true);
      expect(result.getByTestId('members-list').props.contentInsetAdjustmentBehavior).toBe('never');

      await fireEvent.changeText(search, 'ali');
      await waitFor(() => expect(result.getByText('1 of 2 members matches')).toBeTruthy(), {
        timeout: 3000,
      });
      // Stats follow the filter rather than asserting unfiltered totals.
      expect(result.getByText('Matches')).toBeTruthy();
      expect(result.getByText('of 2 loaded')).toBeTruthy();
      expect(result.queryByText('Members')).toBeNull();
      // The settled count is announced after the typing pause.
      await waitFor(() => expect(spy).toHaveBeenCalledWith('1 of 2 members matches'), {
        timeout: 8000,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('qualifies a zero-match search to the loaded pages and offers Load more there', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) =>
      params?.offset === 2
        ? { data: [CAROL], totalCount: 40 }
        : { data: [ALICE, BOB], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });

    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy(), {
      timeout: 3000,
    });
    // Not a global no-match: only the loaded pages were searched.
    expect(result.getByText(/among the 2 members shown here/)).toBeTruthy();
    expect(result.getByText(/not loaded yet/)).toBeTruthy();
    // Exactly one Load more (the empty state's); the footer does not repeat it.
    expect(result.getAllByText('Load more members')).toHaveLength(1);

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(mockedOpenrouter.fetchOrganizationMembers).toHaveBeenCalledWith(
        expect.objectContaining({ offset: 2 }),
        expect.anything()
      )
    );
    await fireEvent.press(result.getByText('Clear search'));
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy(), { timeout: 3000 });
  });

  it('surfaces a zero-match Load-more failure beside its button, exactly once', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (params?.offset === 2) {
        throw new ApiError({ kind: 'server', message: 'The next members page failed.' });
      }
      return { data: [ALICE, BOB], totalCount: 40 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });

    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getAllByText('Load more members')).toHaveLength(1);

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('The next members page failed.')).toBeTruthy(), {
      timeout: 3000,
    });
    // Beside the empty-state button — and not duplicated in the footer,
    // below the fold where the press produced no visible result.
    expect(result.getAllByText('The next members page failed.')).toHaveLength(1);
    expect(result.getByText(/No members match/)).toBeTruthy();
  });
});

describe('row grouping, header counts and avatar wells', () => {
  it('composes each member row into one accessible stop with a bordered avatar', async () => {
    givenRoster([ALICE, BOB], 2);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), { timeout: 3000 });

    // Grouped: the row's one stop is name+email only — the 'Admin, 1 member'
    // header directly above it already states the role in traversal.
    expect(result.getByLabelText('Alice Example, alice@example.com')).toBeTruthy();
    // Role headers announce their count as part of the heading.
    expect(result.getByLabelText('Admin, 1 member')).toBeTruthy();

    const initials = result.getByText('AE', { includeHiddenElements: true });
    const avatar = ancestorsOf(initials)[0];
    const avatarStyle = StyleSheet.flatten(avatar?.props.style as never) as
      Record<string, unknown> | undefined;
    expect(avatarStyle).toMatchObject({
      width: 36,
      height: 36,
      alignItems: 'center',
      justifyContent: 'center',
    });
    expect(avatarStyle?.borderWidth).toBeGreaterThan(0);
    expect([themes.light.colors.borderStrong, themes.dark.colors.borderStrong]).toContain(
      avatarStyle?.borderColor
    );
  });

  it('lets the role detail wrap to two lines and stat details past two lines', async () => {
    givenRoster([DAVE_NO_ROLE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Dave Example')).toBeTruthy(), { timeout: 3000 });

    const detail = result
      .getAllByText('Role not reported')
      .find((node) => node.props.numberOfLines === 2);
    expect(detail).toBeTruthy();
    // The row's one accessible stop still carries the role when ungrouped.
    expect(result.getByLabelText('Dave Example, dave@example.com, Role not reported')).toBeTruthy();
    // Six lines, not four: at 2.0x Dynamic Type in a 142dp cell the longest
    // qualifier detail needs five, and four ellipsized its tail away.
    expect(result.getByText('1 with no role on the record').props.numberOfLines).toBe(6);
  });
});

describe('credential checking states', () => {
  it('shows a retryable error when the first check fails, and the skeleton while checking with a profile', async () => {
    const result = await renderScreen(<MembersScreen />, { tier: null });

    // Settled checking + retained error + no profile: retryable error state,
    // never the perpetual skeleton and never the definitive no-account copy.
    const failure = new ApiError({ kind: 'offline', message: 'You are offline.' });
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        hydrated: true,
        error: failure,
      });
    });
    await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText('No account connected')).toBeNull();
    expect(result.getByText('Try again')).toBeTruthy();

    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_1' },
        hydrated: true,
        error: null,
      });
    });
    await waitFor(() => expect(result.getByLabelText(/Loading/)).toBeTruthy(), { timeout: 3000 });
    expect(result.queryByText('No account connected')).toBeNull();
    expect(result.queryByText('Connect a key')).toBeNull();
    expect(result.queryByText('Alice Example')).toBeNull();
  });
});

describe('retained personal-account notices', () => {
  it('phrases a failed background refresh plainly', async () => {
    givenRoster([], 0);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy(), {
      timeout: 3000,
    });

    mockMembers().mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText(/refresh failed to load/)).toBeNull();
    expect(result.getByText('Personal account')).toBeTruthy();
  });

  it('shows an offline notice when a refresh is paused over the retained empty roster', async () => {
    givenRoster([], 0);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy(), {
      timeout: 3000,
    });

    onlineManager.setOnline(false);
    try {
      await pressPullRefresh(result);
      await waitFor(() =>
        expect(result.getByText(/You're offline — showing the last member list/)).toBeTruthy()
      );
      expect(result.getByText('Personal account')).toBeTruthy();
      // The paused retry is disabled, not a live tap that would no-op (#19).
      const retry = result.getByLabelText('Retry member list');
      expect(retry.props.accessibilityState?.disabled).toBe(true);
      const checkAgain = result.getByText('Check again');
      const checkAgainButton = stateAncestor(checkAgain);
      expect(checkAgainButton?.props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: true, busy: false })
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('retained non-empty roster refresh notices', () => {
  it('shows a header PartialNotice with a retry when a background refresh fails over a loaded roster', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText("Couldn't refresh the member list")).toBeNull();

    mockMembers().mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });
    // The retained roster stays on screen behind the notice, and its retry
    // is operable (not busy/paused) once the failed read has settled.
    expect(result.getByText('Alice Example')).toBeTruthy();
    const retry = result.getByLabelText('Retry member list');
    expect(retry.props.accessibilityState?.disabled).not.toBe(true);
  });

  it('shows the offline header notice when a refresh is paused over a loaded roster', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });

    onlineManager.setOnline(false);
    try {
      await pressPullRefresh(result);
      await waitFor(() =>
        expect(result.getByText(/You're offline — showing the last member list/)).toBeTruthy()
      );
      expect(result.getByText('Alice Example')).toBeTruthy();
      // The paused retry is disabled, not a live tap that would no-op.
      const retry = result.getByLabelText('Retry member list');
      expect(retry.props.accessibilityState?.disabled).toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('load-more credential guard', () => {
  it('forces a credential verify when load-more is rejected as unauthorized', async () => {
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    useCredentialStore.setState({ verify: verifyMock });
    try {
      mockMembers().mockImplementation(async (params: { offset?: number }) => {
        if (params?.offset === 2) {
          throw new ApiError({ kind: 'unauthorized', message: 'OpenRouter rejected this key.' });
        }
        return { data: [ALICE, BOB], totalCount: 40 };
      });
      const result = await renderScreen(<MembersScreen />);
      await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
        timeout: 3000,
      });

      await fireEvent.press(result.getByText('Load more members'));
      await waitFor(() => expect(verifyMock).toHaveBeenCalled());
      await waitFor(() => expect(result.getByText('OpenRouter rejected this key.')).toBeTruthy(), {
        timeout: 3000,
      });
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('binds the paged read to a credential guard signal and aborts it on epoch change', async () => {
    let capturedSignal: AbortSignal | undefined;
    const epochAtStart = useCredentialStore.getState().epoch;
    mockMembers().mockImplementation(async (params: { offset?: number }, signal?: AbortSignal) => {
      if (params?.offset === 2) {
        capturedSignal = signal;
        // Hang until the guard aborts, like a backoff sleep would.
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          );
        });
      }
      return { data: [ALICE, BOB], totalCount: 40 };
    });
    try {
      const result = await renderScreen(<MembersScreen />);
      await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
        timeout: 3000,
      });

      await fireEvent.press(result.getByText('Load more members'));
      await waitFor(() => expect(capturedSignal).toBeDefined(), { timeout: 3000 });
      expect(typeof capturedSignal?.aborted).toBe('boolean');

      // An epoch swap mid-flight aborts the signal: the client's retry loop
      // can no longer replay the pinned credential after the swap.
      await act(async () => {
        useCredentialStore.setState({ epoch: epochAtStart + 1 });
      });
      await waitFor(() => expect(capturedSignal?.aborted).toBe(true), { timeout: 3000 });
      // The abort is swallowed by the guard check, never surfaced as a
      // load-more failure under the new credential's fresh roster.
      expect(result.queryByText('Aborted')).toBeNull();
    } finally {
      useCredentialStore.setState({ epoch: epochAtStart });
    }
  });
});

describe('privacy note', () => {
  it('claims in-memory-only retention, never saved to disk', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), { timeout: 3000 });

    expect(result.getByText(/never saved to disk/)).toBeTruthy();
    expect(result.getByText(/only in memory/)).toBeTruthy();
    expect(result.queryByText(/not collected or stored/)).toBeNull();
  });

  it('renders the provenance note as a bordered panel, not a borderless sunken fill', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), { timeout: 3000 });

    const heading = result.getByText('Where these addresses come from');
    expect(hasBorderedAncestor(heading)).toBe(true);
  });
});

describe('match-count reserved slot', () => {
  it('mounts the slot before any search so the roster does not jump', async () => {
    givenRoster([ALICE, BOB], 2);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy(), { timeout: 3000 });

    // Hidden from assistive technology while empty, so the query opts in.
    const slot = result.getByTestId('members-match-slot', { includeHiddenElements: true });
    const flat = StyleSheet.flatten(slot.props.style as never) as Record<string, unknown>;
    expect(typeof flat.minHeight).toBe('number');
    expect(flat.minHeight as number).toBeGreaterThan(0);
    const windowDims = Dimensions.get('window');
    const safeFontScale =
      Number.isFinite(windowDims.fontScale) && windowDims.fontScale > 0 ? windowDims.fontScale : 1;
    const expectedLines = reservedMatchCountLines(
      '1 of 2 members matches',
      safeFontScale,
      windowDims.width,
      TypeScale.caption.fontSize
    );
    expect(flat.minHeight).toBe(TypeScale.caption.lineHeight * safeFontScale * expectedLines);
    expect(result.queryByTestId('members-match-count')).toBeNull();

    await fireEvent.changeText(result.getByTestId('members-search'), 'ali');
    await waitFor(() => expect(result.getByTestId('members-match-count')).toBeTruthy(), {
      timeout: 3000,
    });
    // Same slot, now carrying the text; clearing empties it in place.
    expect(result.getByTestId('members-match-slot')).toBeTruthy();

    await fireEvent.changeText(result.getByTestId('members-search'), '');
    await waitFor(() => expect(result.queryByTestId('members-match-count')).toBeNull(), {
      timeout: 3000,
    });
    expect(result.getByTestId('members-match-slot', { includeHiddenElements: true })).toBeTruthy();
  });
});

describe('role grouping by normalized casing', () => {
  it('merges admin/Admin into one heading with the combined count', async () => {
    const lower = makeMember({ id: 'm-lower', role: 'admin' });
    const titled = makeMember({
      id: 'm-titled',
      first_name: 'Titles',
      last_name: 'Example',
      email: 'titles@example.com',
      role: 'Admin',
    });
    givenRoster([lower, titled, BOB], 3);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy(), { timeout: 3000 });

    expect(result.getByLabelText('Admin, 2 members')).toBeTruthy();
    expect(result.getByLabelText('Member, 1 member')).toBeTruthy();
    // One 'Admin' heading text (the grouped rows carry no role text).
    expect(result.getAllByText('Admin')).toHaveLength(1);
  });
});

describe('search over a roster with no reported total', () => {
  it('qualifies the zero-match to those loaded and offers Load more', async () => {
    givenRoster([ALICE, BOB], null);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy(), { timeout: 3000 });

    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByText(/among the 2 members loaded here/)).toBeTruthy();
    expect(result.getAllByText('Load more members')).toHaveLength(1);
  });
});

describe('empty first page with a positive server total', () => {
  it('is not a personal account and offers Load more from the raw offset', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number; limit?: number }) =>
      params?.limit === 100 ? { data: [ALICE], totalCount: 40 } : { data: [], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('No members listed yet')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText('Personal account')).toBeNull();
    expect(result.getByText(/reports 40 members/)).toBeTruthy();

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
    // Offset from the raw page-1 length (0 here), not the deduped shown count.
    expect(mockedOpenrouter.fetchOrganizationMembers).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 0, limit: 100 }),
      expect.anything()
    );
  });

  it('replaces Load more with the stalled line when the next page is empty but the total says more', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number; limit?: number }) =>
      params?.limit === 100 ? { data: [], totalCount: 40 } : { data: [], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('No members listed yet')).toBeTruthy(), {
      timeout: 3000,
    });

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy());
    expect(result.queryByText('Load more members')).toBeNull();
    expect(result.queryByText('Personal account')).toBeNull();
  });
});

describe('load-more success announcement', () => {
  it('announces Showing N of M when the total is known', async () => {
    const spy = spyOnAnnouncements();
    try {
      mockMembers().mockImplementation(async (params: { offset?: number }) =>
        params?.offset === 2
          ? { data: [BOB, CAROL], totalCount: 3 }
          : { data: [ALICE, BOB], totalCount: 3 }
      );
      const result = await renderScreen(<MembersScreen />);
      await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
        timeout: 3000,
      });

      await fireEvent.press(result.getByText('Load more members'));
      await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy(), {
        timeout: 3000,
      });
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Showing 3 of 3 members'), {
        timeout: 3000,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('empty-string member ids', () => {
  const blankId = (overrides: Partial<OrganizationMember> = {}) =>
    makeMember({ id: '', ...overrides });

  it('treats empty and whitespace ids as id-less in identity', () => {
    const withBlank = blankId();
    const idLess = makeMember({ id: null });
    expect(memberIdentityKey(withBlank)).toBe(memberIdentityKey(idLess));
    expect(memberIdentityKey(makeMember({ id: '   ' }))).toBe(memberIdentityKey(idLess));
    expect(memberIdentityKey(withBlank)).not.toBe('id:');
  });

  it('keeps distinct empty-id members distinct across a merge', () => {
    const one = blankId({ first_name: 'One', email: 'one@example.com' });
    const two = blankId({ first_name: 'Two', email: 'two@example.com' });
    expect(mergeMemberPages([one, two], [])).toHaveLength(2);
    expect(freshMembersAfter([one], [one, two])).toEqual([two]);
  });

  it('renders two empty-id members without collapsing them onto one key', async () => {
    const one = blankId({ first_name: 'One', email: 'one@example.com' });
    const two = blankId({ first_name: 'Two', email: 'two@example.com' });
    givenRoster([one, two], 2);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('One Example')).toBeTruthy(), { timeout: 3000 });
    expect(result.getByText('Two Example')).toBeTruthy();
  });
});

describe('per-object name/identity memoization', () => {
  it('computes a member object once, across passes', () => {
    const member = makeMember({ first_name: 'Immutable' });
    const name = memberName(member);
    const identity = memberIdentityKey(member);
    // Parsed members are immutable; the cache serves the same object in
    // merge/count/build/row/haystack passes without recomputation.
    member.first_name = 'Mutated';
    expect(memberName(member)).toBe(name);
    expect(memberIdentityKey(member)).toBe(identity);
  });
});

describe('reservedMatchCountLines', () => {
  const FONT_SIZE = TypeScale.caption.fontSize;

  it('reserves one line for a typical line at 1.0x on a 360dp phone', () => {
    expect(reservedMatchCountLines('2 of 2 members match', 1, 360, FONT_SIZE)).toBe(1);
  });

  it('reserves two lines for long counts at 1.2x/360dp, where a bare fontScale/width rule would wrap', () => {
    expect(
      reservedMatchCountLines(
        '1,234 of 1,234 members match among those loaded',
        1.2,
        360,
        FONT_SIZE
      )
    ).toBe(2);
  });

  it('does not blanket-reserve two lines at large fontScale when the line still fits', () => {
    expect(reservedMatchCountLines('9 of 9 members match', 2, 390, FONT_SIZE)).toBe(1);
    expect(reservedMatchCountLines('9 of 9 members match', 2.5, 390, FONT_SIZE)).toBe(2);
  });

  it('reserves two lines when dimensions are unknown', () => {
    expect(reservedMatchCountLines('2 of 2 members match', 1, 0, FONT_SIZE)).toBe(2);
    expect(reservedMatchCountLines('2 of 2 members match', Number.NaN, 360, FONT_SIZE)).toBe(2);
  });
});

describe('singular member counts in notices and zero-match bodies', () => {
  it('says "1 loaded member" in the total-unproven notice', async () => {
    givenRoster([ALICE], null);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByText('Showing 1 loaded member')).toBeTruthy();
    expect(result.queryByText(/Showing 1 loaded members/)).toBeNull();
  });

  it('says "1 member loaded here" in the loaded zero-match body', async () => {
    givenRoster([ALICE], null);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/among the 1 member loaded here/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText(/among the 1 members loaded here/)).toBeNull();
  });

  it('says "1 member shown here" in the shortfall zero-match body', async () => {
    givenRoster([ALICE], 40);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/among the 1 member shown here/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText(/among the 1 members shown here/)).toBeNull();
  });
});

/** Flattened style objects of every node in a rendered subtree. */
function subtreeStyles(
  node: unknown,
  out: Record<string, unknown>[] = []
): Record<string, unknown>[] {
  if (!node || typeof node !== 'object') return out;
  const instance = node as { props?: { style?: unknown }; children?: unknown[] };
  if (instance.props?.style != null) {
    try {
      const flat = StyleSheet.flatten(instance.props.style as never) as
        Record<string, unknown> | undefined;
      if (flat && typeof flat === 'object') out.push(flat);
    } catch {
      // A composite prop that merely mentions a style is not a style.
    }
  }
  (instance.children ?? []).forEach((child) => {
    subtreeStyles(child, out);
  });
  return out;
}

describe('loading skeleton shape', () => {
  it('renders bordered card rows with no trailing 56dp block', async () => {
    mockMembers().mockImplementation(() => new Promise(() => {}));
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByTestId('members-skeleton')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByLabelText(/Loading/)).toBeTruthy();

    const styles = subtreeStyles(result.getByTestId('members-skeleton'));
    // Card chrome: a bordered, rounded Surface per row (the loaded shape).
    expect(
      styles.some(
        (style) =>
          typeof style.borderWidth === 'number' &&
          style.borderWidth > 0 &&
          typeof style.borderRadius === 'number' &&
          style.borderRadius > 0
      )
    ).toBe(true);
    // No trailing column block: the generic SkeletonList's 56dp right
    // block is the pop this screen's skeleton exists to remove.
    expect(styles.some((style) => style.width === 56)).toBe(false);
  });
});

describe('load-more latches and pull-to-refresh', () => {
  it('stalled empty-page body stops prescribing Load more, and pull-to-refresh restores the button', async () => {
    let loadMoreCalls = 0;
    mockMembers().mockImplementation(async (params: { limit?: number }) => {
      if (params?.limit === 100) {
        loadMoreCalls += 1;
        return loadMoreCalls === 1
          ? { data: [], totalCount: 40 }
          : { data: [ALICE], totalCount: 40 };
      }
      return { data: [], totalCount: 40 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('No members listed yet')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByText(/Load more members to list them\./)).toBeTruthy();

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy(), {
      timeout: 3000,
    });
    // The body no longer instructs the load-more the action line beneath
    // it no longer offers; it ends with the stall remedy instead.
    expect(result.queryByText(/Load more members to list them/)).toBeNull();
    expect(
      result.getByText(/came back empty\. Pull to refresh to reconcile the list\./)
    ).toBeTruthy();
    expect(result.queryByText('Load more members')).toBeNull();

    // Pull-to-refresh prescribes the remedy — and must actually clear the
    // latch (page 1 here is deep-identical, so no anchor reset fires).
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
  });

  it('exhausted empty-page body drops the load-more instruction', async () => {
    mockMembers().mockImplementation(async (params: { limit?: number }) =>
      params?.limit === 100 ? { data: [], totalCount: 0 } : { data: [], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('No members listed yet')).toBeTruthy(), {
      timeout: 3000,
    });

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned no further members.')).toBeTruthy()
    );
    expect(result.queryByText(/Load more members to list them/)).toBeNull();
    expect(
      result.getByText(/for this organization, but the page loaded here came back empty\./)
    ).toBeTruthy();
  });

  it('pull-to-refresh clears an exhausted footer latch so Load more returns', async () => {
    mockMembers().mockImplementation(async (params: { limit?: number }) =>
      params?.limit === 100
        ? { data: [], totalCount: null }
        : { data: [ALICE, CAROL], totalCount: null }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });

    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned no further members.')).toBeTruthy()
    );
    expect(result.queryByText('Load more members')).toBeNull();

    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText('OpenRouter returned no further members.')).toBeNull();
  });
});

describe('retained roster whose refetch returns not-visible', () => {
  it('shows the header PartialNotice with retry over the retained roster', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });

    mockMembers().mockRejectedValueOnce(
      new ApiError({
        kind: 'not_found',
        status: 404,
        message: 'That resource no longer exists or is not visible to this key.',
      })
    );
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });
    // The retained roster stays presented *with* its remedy, not as a
    // silently-current org and not swapped for the personal empty state.
    expect(result.getByText('Alice Example')).toBeTruthy();
    expect(result.queryByText('Personal account')).toBeNull();
    const retry = result.getByLabelText('Retry member list');
    expect(retry.props.accessibilityState?.disabled).not.toBe(true);
  });
});

describe('zero-match Clear search', () => {
  it('announces the restored roster and lands focus on the search input', async () => {
    givenRoster([ALICE, BOB], 2);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy(), { timeout: 3000 });

    const announceSpy = spyOnAnnouncements();
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
      await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy(), {
        timeout: 3000,
      });

      await fireEvent.press(result.getByText('Clear search'));
      await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy(), {
        timeout: 3000,
      });
      expect(result.getByTestId('members-search').props.value).toBe('');

      expect(announceSpy).toHaveBeenCalledWith('Search cleared, showing 2 members');
      if (Platform.OS === 'ios') {
        expect(focusSpy).toHaveBeenCalled();
      }
    } finally {
      announceSpy.mockRestore();
      focusSpy.mockRestore();
    }
  });
});

describe('spillover fixes: list tuning, offline pause, load-more announce/clear, stall remedy', () => {
  it('tunes the roster FlatList like Keys/workspaces', async () => {
    givenRoster([ALICE, BOB], 2);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
    const list = result.getByTestId('members-list');
    expect(list.props.initialNumToRender).toBe(6);
    expect(list.props.maxToRenderPerBatch).toBe(5);
    expect(list.props.windowSize).toBe(3);
  });

  it('reads paused while offline even before any refresh was attempted', async () => {
    givenRoster([], 0);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy(), {
      timeout: 3000,
    });

    onlineManager.setOnline(false);
    try {
      // No refresh press: fetchStatus never goes `paused`, so only the
      // `|| !online` term can disable these retries.
      await waitFor(() => expect(result.getByLabelText('Retry member list')).toBeTruthy(), {
        timeout: 3000,
      });
      expect(result.getByLabelText('Retry member list').props.accessibilityState?.disabled).toBe(
        true
      );
      const checkAgain = result.getByText('Check again');
      const checkAgainButton = stateAncestor(checkAgain);
      expect(checkAgainButton?.props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: true, busy: false })
      );
      expect(
        ancestorsOf(checkAgain).some(
          (ancestor) => ancestor.props.accessibilityHint === 'Unavailable while offline'
        )
      ).toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('announces a failed load-more natively', async () => {
    const spy = spyOnAnnouncements();
    try {
      mockMembers().mockImplementation(async (params: { offset?: number }) => {
        if (params?.offset === 2) {
          throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
        }
        return { data: [ALICE, BOB], totalCount: 40 };
      });
      const result = await renderScreen(<MembersScreen />);
      await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
        timeout: 3000,
      });
      await fireEvent.press(result.getByText('Load more members'));
      await waitFor(() =>
        expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
      );
      await waitFor(() => expect(spy).toHaveBeenCalledWith('OpenRouter returned a server error.'), {
        timeout: 3000,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('clears a failed first load-more error when a refresh lands a new page 1', async () => {
    let refreshed = false;
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (refreshed) return { data: [FRANK_B], totalCount: 40 };
      if (params?.offset === 2) {
        throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
      }
      return { data: [ALICE, BOB], totalCount: 40 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    // First load-more fails: no extras and no cursor were ever held.
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    refreshed = true;
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText('Frank Bee')).toBeTruthy(), { timeout: 3000 });
    // The stale footer error is gone and the new page 1's shortfall offers
    // Load more again instead of sitting behind account A's failure.
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
    expect(result.getByText('Load more members')).toBeTruthy();
    expect(result.queryByText('Alice Example')).toBeNull();
  });

  it('offers a Refresh list remedy in the stalled empty-page state', async () => {
    mockMembers().mockImplementation(async (params: { limit?: number }) =>
      params?.limit === 100 ? { data: [], totalCount: 40 } : { data: [], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('No members listed yet')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText('Load more members')).toBeNull();
    expect(result.getByText('Refresh list')).toBeTruthy();

    await fireEvent.press(result.getByText('Refresh list'));
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText('Refresh list')).toBeNull();
  });

  it('offers the stall remedy in the footer, then in the zero-match empty state', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) =>
      params?.offset === 2 ? { data: [], totalCount: 40 } : { data: [ALICE, BOB], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy(), {
      timeout: 3000,
    });
    // Footer stall branch: remedy button beside the stall sentence.
    expect(result.getByText('Refresh list')).toBeTruthy();
    expect(result.queryByText('Load more members')).toBeNull();

    // Zero-match: the empty state carries the remedy (exactly one), beside
    // Clear search; the footer copy is suppressed there.
    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByText('Refresh list')).toBeTruthy();
    expect(result.getByText('Clear search')).toBeTruthy();
    expect(result.queryByText('Load more members')).toBeNull();

    await fireEvent.press(result.getByText('Refresh list'));
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
  });
});

describe('retained roster + not-visible refetch under a zero-match search', () => {
  it('keeps the zero-match state instead of hijacking it for Personal account', async () => {
    givenRoster([ALICE, BOB], 2);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Bob Example')).toBeTruthy(), { timeout: 3000 });

    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy(), {
      timeout: 3000,
    });

    // The retained roster's background refetch now answers not-visible
    // (org dissolved / key re-scoped server-side, no epoch change).
    mockMembers().mockRejectedValueOnce(
      new ApiError({
        kind: 'not_found',
        status: 404,
        message: 'That resource no longer exists or is not visible to this key.',
      })
    );
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });

    // The zero-match surface stands — not the personal-account empty state
    // contradicting the retained roster and the header notice above it.
    expect(result.queryByText('Personal account')).toBeNull();
    expect(result.getByText(/No members match/)).toBeTruthy();
    expect(result.getByText('Clear search')).toBeTruthy();
  });
});

describe('Retry-After waits gate members retries and refresh controls', () => {
  it('holds the header retry, the native pull and the handler for the server-named wait', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });

    mockMembers().mockRejectedValueOnce(
      new ApiError({
        kind: 'rate_limited',
        status: 429,
        message: 'OpenRouter rate limited this key.',
        retryAfterMs: 30_000,
      })
    );
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });

    // The header PartialNotice retry is held by the wait it now receives
    // (its accessible name gains the "try again in …" suffix while held).
    expect(result.getByLabelText(/Retry member list/).props.accessibilityState?.disabled).toBe(
      true
    );

    // And the handler itself refuses (iOS strips `enabled`): invoking the
    // pull again inside the wait must not re-fire the read.
    mockMembers().mockClear();
    await pressPullRefresh(result);
    await act(async () => {});
    expect(mockedOpenrouter.fetchOrganizationMembers).not.toHaveBeenCalled();
  });

  it('disables the web Refresh pill during the wait (refreshDisabledUntil threaded)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      givenRoster([ALICE], 1);
      const result = await renderScreen(<MembersScreen />);
      await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
        timeout: 3000,
      });

      mockMembers().mockRejectedValueOnce(
        new ApiError({
          kind: 'rate_limited',
          status: 429,
          message: 'OpenRouter rate limited this key.',
          retryAfterMs: 30_000,
        })
      );
      await pressPullRefresh(result);
      await waitFor(
        () => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(),
        {
          timeout: 3000,
        }
      );

      expect(result.getByTestId('screen-web-refresh').props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: true })
      );
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('header retained-refresh notice announces once', () => {
  it('carries no alert role — the FreshnessNote flip above it announces', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });

    mockMembers().mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });

    const notice = result.getByLabelText("Couldn't refresh the member list");
    expect(notice.props.accessibilityRole).not.toBe('alert');
    // The FreshnessNote's own danger line is the single announcement path.
    expect(result.getByText(/showing data from/)).toBeTruthy();
  });
});

describe('refresh-latch reconciliation', () => {
  function stallRoster() {
    let failNextPage1 = false;
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (params?.offset === 2) return { data: [], totalCount: 40 };
      if (failNextPage1) {
        failNextPage1 = false;
        throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
      }
      return { data: [ALICE, BOB], totalCount: 40 };
    });
    return {
      failNextPage1Refetch: () => {
        failNextPage1 = true;
      },
    };
  }

  it('a failed pull-to-refresh does not resurrect the futile Load-more over a stall', async () => {
    const { failNextPage1Refetch } = stallRoster();
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText('Load more members')).toBeNull();

    failNextPage1Refetch();
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });

    // The stall stands: settling a failed refresh is not a reconciliation.
    expect(result.getByText(/reports more members/)).toBeTruthy();
    expect(result.queryByText('Load more members')).toBeNull();
  });

  it('an offline-paused pull-to-refresh does not resurrect the futile Load-more over a stall', async () => {
    stallRoster();
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText('Load more members')).toBeNull();

    onlineManager.setOnline(false);
    try {
      await pressPullRefresh(result);
      await waitFor(() =>
        expect(result.getByText(/You're offline — showing the last member list/)).toBeTruthy()
      );
      expect(result.getByText(/reports more members/)).toBeTruthy();
      expect(result.queryByText('Load more members')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('a successful deep-identical pull-to-refresh clears the stale load-more error', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (params?.offset === 2) {
        throw new ApiError({ kind: 'server', message: 'The next members page failed.' });
      }
      // Deep-identical page 1 on every read: structural sharing keeps the
      // query.data identity, so no anchoredPage reset can clear the error.
      return { data: [ALICE, BOB], totalCount: 40 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('The next members page failed.')).toBeTruthy(), {
      timeout: 3000,
    });

    await pressPullRefresh(result);
    await waitFor(() => expect(result.queryByText('The next members page failed.')).toBeNull(), {
      timeout: 3000,
    });
    expect(result.getByText('Load more members')).toBeTruthy();
    expect(result.getByText('Alice Example')).toBeTruthy();
  });
});

describe('stalled zero-match body', () => {
  it('prescribes the refresh on screen, not the load-more that was dropped', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) =>
      params?.offset === 2 ? { data: [], totalCount: 40 } : { data: [ALICE, BOB], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText(/reports more members/)).toBeTruthy(), {
      timeout: 3000,
    });

    await fireEvent.changeText(result.getByTestId('members-search'), 'zzz');
    await waitFor(() => expect(result.getByText(/No members match/)).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText(/load more members to search the rest/)).toBeNull();
    expect(
      result.getByText(/not loaded yet\. Pull to refresh to reconcile the list\./)
    ).toBeTruthy();
    expect(result.queryByText('Load more members')).toBeNull();
    expect(result.getByText('Refresh list')).toBeTruthy();
  });
});

describe('shortfall empty page retained-refresh notice', () => {
  function emptyPageRoster(failRefetch: () => boolean) {
    mockMembers().mockImplementation(async (params: { limit?: number }) => {
      if (params?.limit === undefined && failRefetch()) {
        throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
      }
      return { data: [], totalCount: 40 };
    });
  }

  it('marks the stale empty page when the page-1 refresh fails, with a retry', async () => {
    let armed = false;
    emptyPageRoster(() => {
      if (!armed) return false;
      armed = false;
      return true;
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('No members listed yet')).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.queryByText("Couldn't refresh the member list")).toBeNull();

    armed = true;
    await pressPullRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh the member list")).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByText('No members listed yet')).toBeTruthy();
    expect(result.getByLabelText('Retry member list').props.accessibilityState?.disabled).not.toBe(
      true
    );
  });

  it('marks the stale empty page offline when the page-1 refresh pauses', async () => {
    emptyPageRoster(() => false);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('No members listed yet')).toBeTruthy(), {
      timeout: 3000,
    });

    onlineManager.setOnline(false);
    try {
      await pressPullRefresh(result);
      await waitFor(() =>
        expect(result.getByText(/You're offline — showing the last member list/)).toBeTruthy()
      );
      expect(result.getByText('No members listed yet')).toBeTruthy();
      expect(result.getByLabelText('Retry member list').props.accessibilityState?.disabled).toBe(
        true
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('load-more controls offline', () => {
  it('disables Load-more and its error retry while offline, with the offline hint', async () => {
    mockMembers().mockImplementation(async (params: { offset?: number }) => {
      if (params?.offset === 2) {
        throw new ApiError({ kind: 'server', message: 'The next members page failed.' });
      }
      return { data: [ALICE, BOB], totalCount: 40 };
    });
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy(), {
      timeout: 3000,
    });
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('The next members page failed.')).toBeTruthy(), {
      timeout: 3000,
    });

    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(
          hostWithTextAndState(result.root, 'Load more members')?.props.accessibilityState
        ).toEqual(expect.objectContaining({ disabled: true }))
      );
      const loadMoreText = result.getByText('Load more members');
      expect(
        ancestorsOf(loadMoreText).some(
          (ancestor) => ancestor.props.accessibilityHint === 'Unavailable while offline'
        )
      ).toBe(true);
      // The direct-fetch error retry is paused too — not a live tap that
      // would spin through the client's retries into the same failure.
      await waitFor(() =>
        expect(hostWithTextAndState(result.root, 'Try again')?.props.accessibilityState).toEqual(
          expect.objectContaining({ disabled: true, busy: false })
        )
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('members search autofill', () => {
  it('sets autoComplete="off" on the email-fragment search field', async () => {
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), { timeout: 3000 });
    expect(result.getByTestId('members-search').props.autoComplete).toBe('off');
  });
});

describe('roster FlatList key namespaces', () => {
  it('namespaces member keys so a crafted id cannot collide with a header or identity key', async () => {
    // id 'header-admin' would duplicate the Admin role header's key verbatim.
    const headerNamed = makeMember({ id: 'header-admin', email: 'hunter@example.com' });
    // An id-less member whose identity key, suffixed, is exactly the string
    // the impostor below carries as its raw id.
    const idLessBob = makeMember({
      id: null,
      first_name: 'Bob',
      last_name: 'Example',
      email: 'bob@example.com',
      role: 'member',
    });
    const impostor = makeMember({
      id: 'bob example:bob@example.com:member#0',
      first_name: 'Zed',
      last_name: 'Zulu',
      email: 'zed@example.com',
      role: 'member',
    });
    givenRoster([headerNamed, impostor, idLessBob], 3);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Zed Zulu')).toBeTruthy(), { timeout: 3000 });

    const data = result.getByTestId('members-list').props.data as {
      type: string;
      key: string;
    }[];
    const keys = data.map((item) => item.key);
    expect(new Set(keys).size).toBe(keys.length);
    // The header keeps its own key; the member carrying that id is namespaced.
    expect(keys).toContain('header-admin');
    expect(keys).toContain('member-id:header-admin');
    expect(keys).toContain('member-id:bob example:bob@example.com:member#0');
    expect(keys).toContain('member-identity:bob example:bob@example.com:member#0');
  });
});

describe('settled screen ignores probe flips and height-only resizes', () => {
  it('commits zero times when isRevalidating flips around a foreground verify', async () => {
    let commits = 0;
    givenRoster([ALICE], 1);
    const result = await renderScreen(
      <React.Profiler
        id="members-screen"
        onRender={() => {
          commits += 1;
        }}
      >
        <MembersScreen />
      </React.Profiler>
    );
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy(), {
      timeout: 3000,
    });
    await act(async () => {});
    commits = 0;
    await act(async () => {
      useCredentialStore.setState({ isRevalidating: true });
    });
    await act(async () => {
      useCredentialStore.setState({ isRevalidating: false });
    });
    expect(commits).toBe(0);
    expect(result.getByText('Alice Example')).toBeTruthy();
  });

  it('height-only dimension changes (keyboard frames) do not re-render the width probe; width changes do', async () => {
    interface FakeFrame {
      width: number;
      height: number;
      scale: number;
      fontScale: number;
    }
    const handlers: ((event: { window: FakeFrame; screen: FakeFrame }) => void)[] = [];
    const spy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: never
    ) => {
      if (type === 'change') handlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    const emit = async (frame: FakeFrame) => {
      await act(async () => {
        for (const handler of [...handlers]) handler({ window: frame, screen: frame });
      });
    };

    function WidthProbe() {
      const width = useMembersWindowWidth();
      return <RNText>{`w=${width}`}</RNText>;
    }

    let commits = 0;
    try {
      const result = await renderScreen(
        <React.Profiler
          id="members-width-probe"
          onRender={() => {
            commits += 1;
          }}
        >
          <WidthProbe />
        </React.Profiler>
      );
      const shown = String(
        (result.getByText(/w=/) as unknown as { children: unknown[] }).children[0] ?? ''
      );
      const initialWidth = Number(shown.replace('w=', ''));
      expect(Number.isFinite(initialWidth)).toBe(true);

      await act(async () => {});
      commits = 0;
      // Keyboard slide: height streams, width/fontScale unchanged.
      await emit({ width: initialWidth, height: 900, scale: 2, fontScale: 1 });
      await emit({ width: initialWidth, height: 700, scale: 2, fontScale: 1 });
      expect(commits).toBe(0);

      // A genuine width change (rotation) lands exactly once.
      const nextWidth = initialWidth + 40;
      await emit({ width: nextWidth, height: 700, scale: 2, fontScale: 1 });
      await waitFor(() => expect(result.getByText(`w=${nextWidth}`)).toBeTruthy(), {
        timeout: 3000,
      });
      expect(commits).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });
});
