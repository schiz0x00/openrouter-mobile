/**
 * Members screen — the roster, its honest counts, and its two empty shapes.
 *
 * The behaviours pinned here:
 *
 *   - A personal account (a successful empty roster, or the API's not-visible
 *     `not_found` error for this route) is the *normal* case and renders the
 *     neutral "Personal account" empty state — no danger icon, no danger
 *     headline, no `alert` role, and never the not-visible error message that
 *     used to render as a red catastrophe above copy saying nothing was
 *     broken. A genuine load failure (5xx) still renders `ErrorState` with a
 *     retry.
 *   - The roster is a virtualized `FlatList`, not every row mounted in a
 *     `ScrollView`; pull-to-refresh on it refetches the roster.
 *   - When the route's `totalCount` exceeds the page held, a shortfall notice
 *     says so and the header counts are labelled as counts of those shown.
 *     When the total is complete — or not reported at all — no total is
 *     asserted beyond the response.
 *   - Role grouping: several roles render a header per role; a single role
 *     renders one flat list with no header over itself. Nameless members fall
 *     back through name → email local part → neutral label, never blank.
 *   - Search filters the roster in memory by the name/email a row shows.
 *   - A regular key sees the Management gate, unchanged.
 */

import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import { Platform, StyleSheet } from 'react-native';

import MembersScreen, { memberName } from '../members';
import { ApiError } from '../../lib/api/errors';
import type { OrganizationMember } from '../../lib/api/schemas';
import { useCredentialStore } from '../../state/credential';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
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
 * The accessibility roles carried by a node's ancestors. `ErrorState` puts its
 * `alert` role on a container that is not itself an accessible stop (the retry
 * inside must stay independently focusable), so `getByRole('alert')` cannot see
 * it — the States suite reaches it the same way, by walking the parent chain.
 */
function ancestorRoles(node: { parent: unknown }): unknown[] {
  return ancestorsOf(node).map((ancestor) => ancestor.props.accessibilityRole);
}

beforeEach(() => {
  resetApi();
  givenRoster([], 0);
});

/* ------------------------------------------------------- memberName unit -- */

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

/* ---------------------------------------------- the personal-account case -- */

describe('a personal account with no organization', () => {
  it('renders the neutral empty state for a successful empty roster', async () => {
    givenRoster([], 0);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy());
    expect(
      result.getByText('This account has no organization members. Nothing is broken.')
    ).toBeTruthy();
    // Neutral means neutral: no alert role on the state or anything around
    // it, and neither the old danger headline nor any not-visible wording
    // anywhere above it.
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

/* ------------------------------------------------- genuine load failures -- */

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
    // The danger state's alert role rides on the container around its
    // headline (see `ancestorRoles`), which is what makes this a catastrophe
    // shape rather than the neutral personal-account one.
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

/* ------------------------------------------------------------ the roster -- */

describe('the roster list', () => {
  it('renders rows in a FlatList and pull-to-refresh refetches', async () => {
    givenRoster([ALICE, CAROL], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy());
    const list = result.getByTestId('members-list');
    // The roster is virtualized, not mapped into Screen's ScrollView: the
    // screen root is a plain View (`scroll={false}`, so Screen renders no
    // ScrollView of its own) and the rows render through the `members-list`
    // FlatList inside it. The Keys suite pins its list the same way — the
    // testID is set on the FlatList itself.
    expect(result.getByTestId('members-screen').type).toBe('View');
    expect(list.type).toBe('RCTScrollView');
    expect(result.getByText('Carol Example')).toBeTruthy();
    const refreshControl = list.props.refreshControl as {
      props: { onRefresh: () => void };
    };
    const callsBefore = mockedOpenrouter.fetchOrganizationMembers.mock.calls.length;
    await act(async () => {
      refreshControl.props.onRefresh();
    });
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
    // Header + one row value each: 'Admin' heads two rows, 'Member' one, and
    // the unreported role is grouped and labelled rather than dropped.
    expect(result.getAllByText('Admin')).toHaveLength(3);
    expect(result.getAllByText('Member')).toHaveLength(2);
    expect(result.getAllByText('Role not reported')).toHaveLength(2);
    // The grouped counts ride beside their headers.
    expect(result.getByText('3')).toBeTruthy();
  });

  it('renders one flat list with no role header over a single role', async () => {
    givenRoster([ALICE, CAROL], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    // Two row values and nothing else: a lone 'Admin' header over an
    // all-admin roster would be a heading over itself.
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

/* ------------------------------------------------------------- searching -- */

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

/* --------------------------------------------------------- honest totals -- */

describe('header counts against the reported total', () => {
  it('shows a shortfall notice and labels counts of those shown when the page is short', async () => {
    givenRoster([ALICE, DAVE_NO_ROLE], 40);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Showing 2 of 40 members')).toBeTruthy());
    expect(result.getByText(/not listed here/)).toBeTruthy();
    // The notice body and the role stat both label their counts as counts of
    // those shown — the phrase appears in each, and in neither when the page
    // is complete (asserted in the test below).
    expect(result.getAllByText(/of those shown/).length).toBeGreaterThanOrEqual(2);
    expect(result.getByText('Members shown')).toBeTruthy();
    expect(result.getByText('of 40 total')).toBeTruthy();
    expect(result.getByText(/with no role on the record · of those shown/)).toBeTruthy();
  });

  it('asserts no shortfall when the page is the whole roster', async () => {
    givenRoster([ALICE, CAROL], 2);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.queryByText(/Showing .* of .* members/)).toBeNull();
    expect(result.queryByText('Members shown')).toBeNull();
    expect(result.getByText('Members')).toBeTruthy();
  });

  it('never asserts a total the route did not report', async () => {
    givenRoster([ALICE, CAROL], null);
    const result = await renderScreen(<MembersScreen />);

    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.queryByText(/Showing .* of .* members/)).toBeNull();
    expect(result.queryByText('Members shown')).toBeNull();
    expect(result.getByText('In the response OpenRouter returned')).toBeTruthy();
  });
});

/* ------------------------------------------------------------------ gates -- */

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
    expect(result.queryByText('Personal account')).toBeNull();
    // This screen gates on a Management key, so its Connect prompt must say
    // so via the shared `intent` param rather than opening a plain Connect.
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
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

describe('retained empty roster and offline first load (items 24/25)', () => {
  it('keeps the personal-account state when a background refetch fails', async () => {
    givenRoster([], 0);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Personal account')).toBeTruthy());

    (mockedOpenrouter.fetchOrganizationMembers as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const list = result.getByTestId('members-list');
    const refreshControl = list.props.refreshControl as { props: { onRefresh: () => void } };
    await act(async () => {
      refreshControl.props.onRefresh();
    });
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
    (mockedOpenrouter.fetchOrganizationMembers as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 2 ? { data: page2, totalCount: 3 } : { data: page1, totalCount: 3 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.queryByText('Load more members')).toBeNull();
    expect(result.queryByText(/Showing 2 of 3 members/)).toBeNull();
  });

  it('marks exhausted when a page returns no new members, with an error retry path', async () => {
    (mockedOpenrouter.fetchOrganizationMembers as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 2
          ? { data: [ALICE, BOB], totalCount: 40 }
          : { data: [ALICE, BOB], totalCount: 40 }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned no further members.')).toBeTruthy()
    );
    expect(result.queryByText('Load more members')).toBeNull();
  });

  it('drops page-2 rows when the credential epoch changes (account swap)', async () => {
    const frankB = makeMember({
      id: 'm-frank-b',
      first_name: 'Frank',
      last_name: 'Bee',
      email: 'frank@b.example.com',
      role: 'admin',
    });
    let swapped = false;
    (mockedOpenrouter.fetchOrganizationMembers as jest.Mock).mockImplementation(
      async (params: { offset?: number }) => {
        if (swapped) return { data: [frankB], totalCount: 1 };
        return params?.offset === 2
          ? { data: [CAROL], totalCount: 3 }
          : { data: [ALICE, BOB], totalCount: 3 };
      }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    // Account A's page-2 row (`extraMembers`) is now part of the roster.
    await waitFor(() => expect(result.getByText('Carol Example')).toBeTruthy());
    expect(result.queryByText('Load more members')).toBeNull();

    // Credential swap: epoch bump + a different account's profile. Without
    // an epoch reset, `extraMembers=[CAROL]` and `fetchedTotal=3` would
    // merge into account B's roster below.
    swapped = true;
    await act(async () => {
      useCredentialStore.setState({
        epoch: 2,
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_2' },
      });
    });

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
    const frankB = makeMember({
      id: 'm-frank-b',
      first_name: 'Frank',
      last_name: 'Bee',
      email: 'frank@b.example.com',
      role: 'admin',
    });
    let swapped = false;
    (mockedOpenrouter.fetchOrganizationMembers as jest.Mock).mockImplementation(
      async (params: { offset?: number }) => {
        if (swapped) return { data: [frankB], totalCount: 40 };
        if (params?.offset === 2) {
          throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
        }
        return { data: [ALICE, BOB], totalCount: 40 };
      }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    swapped = true;
    await act(async () => {
      useCredentialStore.setState({
        epoch: 2,
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_2' },
      });
    });

    await waitFor(() => expect(result.getByText('Frank Bee')).toBeTruthy());
    // The previous account's load-more error is gone, and account B's
    // shortfall (1 of 40) offers Load more again rather than staying in
    // whatever terminal load-more state account A left behind.
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
    expect(result.queryByText('OpenRouter returned no further members.')).toBeNull();
    expect(result.getByText('Load more members')).toBeTruthy();
    expect(result.queryByText('Alice Example')).toBeNull();
  });

  it('clears load-more exhausted state when the credential epoch changes', async () => {
    const frankB = makeMember({
      id: 'm-frank-b',
      first_name: 'Frank',
      last_name: 'Bee',
      email: 'frank@b.example.com',
      role: 'admin',
    });
    let swapped = false;
    (mockedOpenrouter.fetchOrganizationMembers as jest.Mock).mockImplementation(
      async (params: { offset?: number }) => {
        if (swapped) return { data: [frankB], totalCount: 40 };
        return params?.offset === 2
          ? { data: [ALICE, BOB], totalCount: 40 }
          : { data: [ALICE, BOB], totalCount: 40 };
      }
    );
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Load more members')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more members'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned no further members.')).toBeTruthy()
    );

    swapped = true;
    await act(async () => {
      useCredentialStore.setState({
        epoch: 2,
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_2' },
      });
    });

    await waitFor(() => expect(result.getByText('Frank Bee')).toBeTruthy());
    expect(result.queryByText('OpenRouter returned no further members.')).toBeNull();
    expect(result.getByText('Load more members')).toBeTruthy();
  });
});

describe('web refresh on the scroll={false} branch (item 18)', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenRoster([ALICE], 1);
    const result = await renderScreen(<MembersScreen />);
    await waitFor(() => expect(result.getByText('Alice Example')).toBeTruthy());
    (mockedOpenrouter.fetchOrganizationMembers as jest.Mock).mockClear();

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchOrganizationMembers).toHaveBeenCalled());
  });
});
