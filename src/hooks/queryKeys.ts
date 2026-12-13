/**
 * Query-key factories.
 *
 * A module of their own, with no imports, so that the credential store can
 * seed a cache entry (`['key', 'info', …]`) without depending on react-query
 * or on the hooks module, which depends on the store. The rules the keys
 * follow are documented in `hooks/queries.ts`.
 */

import type { CredentialTier } from '../lib/storage/vault';

export const queryKeys = {
  // `epoch` is the credential-identity discriminator. It is the last element of
  // every credential-scoped key — including the invalidation prefixes below,
  // which match by prefix, so a stale prefix would silently not match.
  keyInfo: (tier: CredentialTier | null, epoch: number) =>
    ['key', 'info', tier ?? 'none', epoch] as const,
  credits: (tier: CredentialTier | null, epoch: number) =>
    ['credits', tier ?? 'none', epoch] as const,
  analyticsMeta: (tier: CredentialTier | null, epoch: number) =>
    ['analytics', 'meta', tier ?? 'none', epoch] as const,
  /**
   * `bucket` is the range key plus the requested granularity (`'7d:day'`) or
   * `'7d:none'` for a ranking query. Two requests over the same window that
   * differ only in whether they are bucketed return different row shapes, so
   * the granularity has to be part of the identity rather than only of the
   * request body.
   */
  analytics: (tier: CredentialTier | null, bucket: string, fingerprint: string, epoch: number) =>
    ['analytics', 'query', tier ?? 'none', bucket, fingerprint, epoch] as const,
  activity: (tier: CredentialTier | null, epoch: number) =>
    ['activity', tier ?? 'none', epoch] as const,
  models: () => ['models', 'public'] as const,
  providerIcons: () => ['providers', 'icons'] as const,
  userModels: (tier: CredentialTier | null, epoch: number) =>
    ['models', 'user', tier ?? 'none', epoch] as const,
  model: (id: string) => ['model', id] as const,
  modelEndpoints: (id: string) => ['model', id, 'endpoints'] as const,
  generation: (id: string, epoch: number) => ['generation', id, epoch] as const,
  generationContent: (id: string, epoch: number) => ['generation', id, 'content', epoch] as const,
  apiKeys: (tier: CredentialTier | null, epoch: number) =>
    ['keys', 'list', tier ?? 'none', epoch] as const,
  /**
   * One key, by hash. Its own key rather than a filter over the list, because
   * the list is one offset page of an account that may hold more.
   */
  apiKey: (hash: string, tier: CredentialTier | null, epoch: number) =>
    ['keys', 'one', hash, tier ?? 'none', epoch] as const,
  organizationMembers: (tier: CredentialTier | null, epoch: number) =>
    ['organization', 'members', tier ?? 'none', epoch] as const,
  guardrails: (tier: CredentialTier | null, epoch: number) =>
    ['guardrails', tier ?? 'none', epoch] as const,
  guardrailAssignments: (tier: CredentialTier | null, id: string, epoch: number) =>
    ['guardrails', id, 'assignments', tier ?? 'none', epoch] as const,
  /**
   * The bulk assignment counts (`fetchAll*Assignments`, grouped client-side).
   * Its own root segment so invalidating one guardrail's assignments does not
   * match it, and so it can be invalidated as a whole after any assignment
   * write.
   */
  guardrailAssignmentCounts: (tier: CredentialTier | null, epoch: number) =>
    ['guardrailAssignmentCounts', tier ?? 'none', epoch] as const,
};
