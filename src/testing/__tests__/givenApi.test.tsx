/**
 * `givenApi` wraps a bare-array stub for a `{data, totalCount}` list fetcher
 * with its length as the total (a complete fixture list has no other total);
 * object-form stubs and non-list bare arrays pass through untouched.
 */

import { givenApi, mockedOpenrouter } from '../screen';

describe('givenApi list-fetcher wrapping', () => {
  const wrapCases: {
    fetcher: string;
    given: () => void;
    run: () => Promise<unknown>;
    expected: unknown;
  }[] = [
    {
      fetcher: 'fetchWorkspaces',
      given: () => givenApi({ fetchWorkspaces: [{ id: 'w1' }, { id: 'w2' }] }),
      run: () => mockedOpenrouter.fetchWorkspaces(),
      expected: { data: [{ id: 'w1' }, { id: 'w2' }], totalCount: 2 },
    },
    {
      fetcher: 'fetchOrganizationMembers',
      given: () => givenApi({ fetchOrganizationMembers: [{ id: 'm1' }] }),
      run: () => mockedOpenrouter.fetchOrganizationMembers(),
      expected: { data: [{ id: 'm1' }], totalCount: 1 },
    },
    {
      fetcher: 'fetchByokCredentials',
      given: () => givenApi({ fetchByokCredentials: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }] }),
      run: () => mockedOpenrouter.fetchByokCredentials(),
      expected: { data: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }], totalCount: 3 },
    },
    {
      fetcher: 'fetchAllOrganizationMembers',
      given: () => givenApi({ fetchAllOrganizationMembers: [{ id: 'm1' }, { id: 'm2' }] }),
      run: () => mockedOpenrouter.fetchAllOrganizationMembers(),
      expected: { data: [{ id: 'm1' }, { id: 'm2' }], totalCount: 2 },
    },
  ];

  for (const { fetcher, given, run, expected } of wrapCases) {
    it(`wraps a bare array for ${fetcher} with its length as the total`, async () => {
      given();
      await expect(run()).resolves.toEqual(expected);
    });
  }

  it('wraps an empty bare array with a zero total, not a missing one', async () => {
    givenApi({ fetchWorkspaces: [] });
    await expect(mockedOpenrouter.fetchWorkspaces()).resolves.toEqual({
      data: [],
      totalCount: 0,
    });
  });

  it('passes an object-form stub through untouched, explicit total included', async () => {
    givenApi({ fetchByokCredentials: { data: [{ id: 'b1' }], totalCount: 40 } });
    await expect(mockedOpenrouter.fetchByokCredentials()).resolves.toEqual({
      data: [{ id: 'b1' }],
      totalCount: 40,
    });
  });

  it('passes a bare array for a non-list fetcher through untouched', async () => {
    // `fetchAllApiKeys`' delegation in `resetApi` reads `fetchApiKeys` as a
    // bare array; wrapping it would break that read.
    givenApi({ fetchApiKeys: [{ hash: 'k1' }] });
    await expect(mockedOpenrouter.fetchApiKeys()).resolves.toEqual([{ hash: 'k1' }]);
  });
});
