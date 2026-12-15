/**
 * Query-key factories. A module of their own, with no imports, so the
 * credential store can seed a cache entry without depending on react-query
 * or the hooks module. Key rules are documented in `hooks/queries.ts`.
 */

import type { CredentialTier } from '../lib/storage/vault';

export const queryKeys = {
  // `epoch` (credential identity) is the last element of every
  // credential-scoped key, including invalidation prefixes, which match
  // by prefix — a stale prefix would silently not match.
  keyInfo: (tier: CredentialTier | null, epoch: number) =>
    ['key', 'info', tier ?? 'none', epoch] as const,
  credits: (tier: CredentialTier | null, epoch: number) =>
    ['credits', tier ?? 'none', epoch] as const,
  analyticsMeta: (tier: CredentialTier | null, epoch: number) =>
    ['analytics', 'meta', tier ?? 'none', epoch] as const,
  // `bucket` carries range + granularity ('7d:day' / '7d:none'): bucketed
  // and ranking queries over one window return different row shapes.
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
  // One key by hash, not a filter over the list (one page of many).
  apiKey: (hash: string, tier: CredentialTier | null, epoch: number) =>
    ['keys', 'one', hash, tier ?? 'none', epoch] as const,
  organizationMembers: (tier: CredentialTier | null, epoch: number) =>
    ['organization', 'members', tier ?? 'none', epoch] as const,
  guardrails: (tier: CredentialTier | null, epoch: number) =>
    ['guardrails', tier ?? 'none', epoch] as const,
  guardrailAssignments: (tier: CredentialTier | null, id: string, epoch: number) =>
    ['guardrails', id, 'assignments', tier ?? 'none', epoch] as const,
  // Own root segment so invalidating one guardrail's assignments does not
  // match the bulk counts, and vice versa.
  guardrailAssignmentCounts: (tier: CredentialTier | null, epoch: number) =>
    ['guardrailAssignmentCounts', tier ?? 'none', epoch] as const,
};
