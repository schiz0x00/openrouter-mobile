/**
 * Capability matrix.
 *
 * OpenRouter has exactly two credential classes and they are not a subset
 * relationship:
 *
 *   - **Regular inference key** (`sk-or-v1-…`): runs completions, and can call
 *     `GET /api/v1/key`, `GET /api/v1/generation`, `GET /api/v1/generation/content`.
 *   - **Management key**: admin only. Explicitly *cannot* run inference. It is
 *     the only credential that can read `/credits`, `/activity`,
 *     `/analytics/*`, and the whole `/keys` surface.
 *
 * The tier is therefore detected at runtime from `GET /api/v1/key`
 * (`is_management_key`) and every screen in the app is gated on it. Nothing in
 * the UI pretends a capability exists for the credential in hand; a screen that
 * needs a Management key says so and links to where one is created.
 *
 * Source: https://openrouter.ai/docs/guides/overview/auth/management-api-keys
 */

import type { CredentialTier } from '../storage/vault';

export const MANAGEMENT_KEYS_URL = 'https://openrouter.ai/settings/management-keys';
// /credits 308-redirects; the settings path is the stable one.
export const CREDITS_URL = 'https://openrouter.ai/settings/credits';
export const KEYS_URL = 'https://openrouter.ai/settings/keys';
export const LOGS_URL = 'https://openrouter.ai/logs';

/** Every capability the app knows how to expose, and what unlocks it. */
export type Capability =
  /** `GET /api/v1/key` — per-key usage, limits, free-tier quota. */
  | 'key.introspect'
  /** `GET /api/v1/models`, `/models/user` — public, works with any key. */
  | 'models.catalog'
  /** `GET /api/v1/generation?id=`, `/generation/content?id=` */
  | 'generation.detail'
  /** `GET /api/v1/credits` — account balance. Management only. */
  | 'credits.balance'
  /** `GET /api/v1/activity` — 30-day rollup. Management only. */
  | 'activity.rollup'
  /** `POST /api/v1/analytics/query` + `/analytics/meta`. Management only. */
  | 'analytics.query'
  /** `GET/POST/PATCH/DELETE /api/v1/keys[/{hash}]`. Management only. */
  | 'keys.manage'
  /**
   * `GET /api/v1/organization/members`. Management only. The endpoint wrapper
   * is `fetchOrganizationMembers`, and the screen that gates on it is
   * `app/members.tsx`.
   */
  /** `GET/POST/PATCH/DELETE /api/v1/byok[/{id}]`. Management only. */
  | 'byok.manage'
  /**
   * `GET/POST/PATCH/DELETE /api/v1/workspaces[/{id}]`, the per-workspace
   * budget routes, and the workspace member routes. Management only.
   */
  | 'workspaces'
  | 'organization.members'
  /**
   * `GET/POST/PATCH/DELETE /api/v1/guardrails[/{id}]` and the guardrail
   * assignment routes. Management only.
   */
  | 'guardrails.manage'
  /**
   * `POST /api/v1/chat/completions` — regular keys only. This is a property of
   * the *credential*, not of the app: this app has no completions surface. It
   * appears only in the Settings capability table, which is titled as a
   * description of what the key can do on OpenRouter's API.
   */
  | 'completions.send';

const REGULAR: ReadonlySet<Capability> = new Set<Capability>([
  'key.introspect',
  'models.catalog',
  'generation.detail',
  'completions.send',
]);

/**
 * Note what is *absent*: a Management key cannot run inference, so
 * `completions.send` is not in this set even though it is in `REGULAR`. The
 * two sets are not nested and the app must not imply otherwise.
 */
const MANAGEMENT: ReadonlySet<Capability> = new Set<Capability>([
  'key.introspect',
  'models.catalog',
  'generation.detail',
  'credits.balance',
  'activity.rollup',
  'analytics.query',
  'keys.manage',
  'byok.manage',
  'workspaces',
  'organization.members',
  'guardrails.manage',
]);

/** No credential connected at all. */
export const ANONYMOUS: ReadonlySet<Capability> = new Set<Capability>(['models.catalog']);

export function capabilitiesFor(tier: CredentialTier | null | undefined): ReadonlySet<Capability> {
  if (tier === 'management') return MANAGEMENT;
  if (tier === 'regular') return REGULAR;
  return ANONYMOUS;
}

export function can(tier: CredentialTier | null | undefined, capability: Capability): boolean {
  return capabilitiesFor(tier).has(capability);
}

/**
 * Capabilities a `GatedState` can ever be rendered for: the ones whose absence
 * is fixed by *upgrading the credential*. `key.introspect`, `models.catalog`
 * and `generation.detail` work with any key, and `completions.send` is the
 * mirror case — a Management key lacks it, and no screen would be fixed by
 * asking for a Management key instead.
 *
 * Typing the record this way means a misspelled or newly-added capability is a
 * compile error rather than a `GatedState` that silently renders nothing.
 */
export type GatedCapability = Exclude<
  Capability,
  'key.introspect' | 'models.catalog' | 'generation.detail' | 'completions.send'
>;

/** A short, screen-level summary of why a Management key is being asked for. */
export const MANAGEMENT_REQUIRED_COPY: Record<GatedCapability, { title: string; body: string }> = {
  'credits.balance': {
    title: 'Account balance needs a Management key',
    body: 'OpenRouter only exposes total credits and total spend to Management API keys. A regular key can see its own usage and limits, but not the account balance behind it.',
  },
  'activity.rollup': {
    title: 'Activity needs a Management key',
    body: 'The 30-day activity rollup is an analytics route, and analytics routes reject regular keys.',
  },
  'analytics.query': {
    title: 'Analytics needs a Management key',
    body: 'The analytics query engine — the source for spend-over-time, per-model and per-key breakdowns — is restricted to Management API keys.',
  },
  'keys.manage': {
    title: 'Key management needs a Management key',
    body: 'Creating, editing and deleting API keys is the account-admin surface, which is exactly what a Management key is for.',
  },
  'byok.manage': {
    title: 'Bring-your-own-key needs a Management key',
    body: 'Upstream provider credentials are account-admin records: adding one tells OpenRouter to spend a key you already pay for somewhere else, and OpenRouter encrypts it at rest and never returns it again. That is the account-admin surface.',
  },
  workspaces: {
    title: 'Workspaces need a Management key',
    body: 'A workspace is the scope an OpenRouter key spends in, and its budget is the cap that contains a runaway agent. Listing and setting those is account-admin data.',
  },
  'organization.members': {
    title: 'Members need a Management key',
    body: 'Organization membership is account-admin data.',
  },
  'guardrails.manage': {
    title: 'Guardrails need a Management key',
    body: 'A guardrail is the policy layer that restricts which models, providers and data regions a key may reach. Reading and changing it is account-admin configuration.',
  },
};

/** True when the key tier has been confirmed, as opposed to assumed. */
export function isVerifiedTier(value: unknown): value is CredentialTier {
  return value === 'regular' || value === 'management';
}
