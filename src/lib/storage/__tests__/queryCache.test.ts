/**
 * The persisted slice of the query cache holds public data and nothing else.
 *
 * The allow-list is the privacy contract: the Settings copy says account data
 * is kept in memory, so the one thing these tests must never let through is a
 * balance, a key list or a roster reaching the dehydrated state.
 */

import { QueryClient } from '@tanstack/query-core';
import { dehydrate } from '@tanstack/react-query';

import { queryKeys } from '../../../hooks/queryKeys';
import { isPersistedPublicQuery } from '../queryCache';

const openClients: QueryClient[] = [];
afterEach(() => {
  for (const client of openClients.splice(0)) client.clear();
});

function clientWith(entries: { key: readonly unknown[]; data: unknown }[]): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  openClients.push(client);
  for (const entry of entries) client.setQueryData(entry.key, entry.data);
  return client;
}

describe('isPersistedPublicQuery', () => {
  it('keeps the model catalog and the provider icons', () => {
    const client = clientWith([
      { key: queryKeys.models(), data: [{ id: 'openai/gpt' }] },
      { key: queryKeys.providerIcons(), data: [{ slug: 'openai' }] },
    ]);
    const kept = dehydrate(client, { shouldDehydrateQuery: isPersistedPublicQuery }).queries.map(
      (q) => q.queryKey
    );
    expect(kept).toEqual(expect.arrayContaining([queryKeys.models(), queryKeys.providerIcons()]));
    expect(kept).toHaveLength(2);
  });

  it('never keeps anything credential-scoped', () => {
    const client = clientWith([
      { key: queryKeys.models(), data: [] },
      { key: queryKeys.keyInfo('management', 1), data: { usage: 1 } },
      { key: queryKeys.credits('management', 1), data: { total_credits: 20 } },
      { key: queryKeys.apiKeys('management', 1), data: [{ hash: 'h' }] },
      { key: queryKeys.organizationMembers('management', 1), data: [{ email: 'a@b' }] },
      { key: queryKeys.analytics('management', '7d:day', '{}', 1), data: { rows: [] } },
      { key: queryKeys.userModels('management', 1), data: [] },
      { key: queryKeys.generation('gen-1', 1), data: {} },
      { key: ['byok', 'management', 1], data: { data: [] } },
      { key: ['workspaces', 'management', 1], data: [] },
    ]);
    const kept = dehydrate(client, { shouldDehydrateQuery: isPersistedPublicQuery }).queries.map(
      (q) => q.queryKey
    );
    expect(kept).toEqual([queryKeys.models()]);
  });

  it('does not keep a query that has not succeeded', () => {
    const client = clientWith([]);
    // A failed catalog read has nothing worth storing.
    client.getQueryCache().build(client, { queryKey: queryKeys.models() });
    expect(dehydrate(client, { shouldDehydrateQuery: isPersistedPublicQuery }).queries).toEqual([]);
  });
});
