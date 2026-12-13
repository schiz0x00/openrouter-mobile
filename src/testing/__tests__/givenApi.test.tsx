/**
 * Pins for `givenApi`'s list-fetcher boundary in `../screen`.
 *
 * Production `normalizeListResponse` honestly reports `totalCount: null`
 * for a bare-array wire response — a bare array carries no total, and
 * inventing one there would fabricate pagination state. But a screen test
 * that stubs `fetchWorkspaces: [row]` has set up a *complete fixture list*
 * whose length is its total, and the screens that thread `totalCount`
 * through rendered "2 of 2"-style copy from the un-wrapped shape. So for
 * the `{data, totalCount}` list fetchers a bare array is wrapped at the
 * mock boundary; object-form stubs (explicit totals) and non-list bare
 * arrays pass through untouched.
 */

import { givenApi, mockedOpenrouter } from '../screen';

describe('givenApi list-fetcher wrapping', () => {
  it('wraps a bare array for fetchWorkspaces with its length as the total', async () => {
    givenApi({ fetchWorkspaces: [{ id: 'w1' }, { id: 'w2' }] });
    await expect(mockedOpenrouter.fetchWorkspaces()).resolves.toEqual({
      data: [{ id: 'w1' }, { id: 'w2' }],
      totalCount: 2,
    });
  });

  it('wraps a bare array for fetchOrganizationMembers', async () => {
    givenApi({ fetchOrganizationMembers: [{ id: 'm1' }] });
    await expect(mockedOpenrouter.fetchOrganizationMembers()).resolves.toEqual({
      data: [{ id: 'm1' }],
      totalCount: 1,
    });
  });

  it('wraps a bare array for fetchByokCredentials', async () => {
    givenApi({ fetchByokCredentials: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }] });
    await expect(mockedOpenrouter.fetchByokCredentials()).resolves.toEqual({
      data: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }],
      totalCount: 3,
    });
  });

  it('wraps a bare array for a directly stubbed fetchAllOrganizationMembers', async () => {
    givenApi({ fetchAllOrganizationMembers: [{ id: 'm1' }, { id: 'm2' }] });
    await expect(mockedOpenrouter.fetchAllOrganizationMembers()).resolves.toEqual({
      data: [{ id: 'm1' }, { id: 'm2' }],
      totalCount: 2,
    });
  });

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
