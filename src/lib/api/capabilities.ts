/**
 * Capability matrix. Two credential classes, neither a subset of the other:
 * a regular key runs inference and reads its own key/generations; a
 * Management key cannot run inference but alone reads credits, activity,
 * analytics and the keys surface. Tier is detected from `GET /api/v1/key`
 * (`is_management_key`) and every screen gates on it. Source:
 * https://openrouter.ai/docs/guides/overview/auth/management-api-keys
 */

import type { CredentialTier } from '../storage/vault';

export const MANAGEMENT_KEYS_URL = 'https://openrouter.ai/settings/management-keys';
/** Docs linked from the Management-gate card, beside the create-key URL. */
export const MANAGEMENT_KEYS_DOCS_URL =
  'https://openrouter.ai/docs/guides/overview/auth/management-api-keys';
// /credits 308-redirects; the settings path is the stable one.
export const CREDITS_URL = 'https://openrouter.ai/settings/credits';
export const KEYS_URL = 'https://openrouter.ai/settings/keys';
export const INTEGRATIONS_URL = 'https://openrouter.ai/settings/integrations';
export const LOGS_URL = 'https://openrouter.ai/logs';
/** Verified against the live site (docs link `openrouter.ai/workspaces`). */
export const WORKSPACES_URL = 'https://openrouter.ai/workspaces';
/**
 * Whether a string is well-formed UTF-16. A lone surrogate passes every
 * character-class check, then throws on percent-encoding, so refuse it up
 * front. Mirrors `models.tsx`; ES2024 where available, pair-scan fallback.
 */
function isWellFormedString(value: string): boolean {
  const candidate = value as string & { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === 'function') return candidate.isWellFormed();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Strict model-id check mirroring `isSafeIdentifier` in `./openrouter`:
 * bounded, no whitespace/control/BiDi/`\%#?`, no empty or dot segment.
 * Mirrored (not imported) because this is a leaf module; tests pin both
 * checks against the same invalid corpus.
 */
function isSafeModelId(modelId: string): boolean {
  if (!modelId || modelId.length > 256) return false;
  if (!isWellFormedString(modelId)) return false;
  if (/[\s\u0000-\u001F\u007F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\\%#?]/.test(modelId))
    return false;
  return modelId
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Public model page (`openrouter.ai/{author}/{slug}`), segment-encoded.
 * Null (link disabled) for any id the strict fetch encoders would refuse —
 * never filter segments into a different model's path.
 */
export function modelPageUrl(modelId: string): string | null {
  if (!isSafeModelId(modelId)) return null;
  try {
    const segments = modelId.split('/').map((part) => encodeURIComponent(part));
    return `https://openrouter.ai/${segments.join('/')}`;
  } catch {
    // Ill-formed segment reaching encode: degrade to a disabled link.
    return null;
  }
}
/** Settings deep links: privacy posture and notification preferences. */
export const PRIVACY_SETTINGS_URL = 'https://openrouter.ai/settings/privacy';
export const NOTIFICATIONS_URL = 'https://openrouter.ai/settings/notifications';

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
  /** `GET/POST/PATCH/DELETE /api/v1/byok[/{id}]`. Management only. */
  | 'byok.manage'
  /** `GET /api/v1/organization/members`. Management only. */
  | 'organization.members'
  /** `GET/POST/PATCH/DELETE /api/v1/workspaces[/{id}]` + budget/member routes. Management only. */
  | 'workspaces'
  /** `GET/POST/PATCH/DELETE /api/v1/guardrails[/{id}]` + assignments. Management only. */
  | 'guardrails.manage'
  /**
   * `POST /api/v1/chat/completions` — regular keys only; no completions
   * surface here, so it appears only in Settings' capability table.
   */
  | 'completions.send';

const REGULAR: ReadonlySet<Capability> = new Set<Capability>([
  'key.introspect',
  'models.catalog',
  'generation.detail',
  'completions.send',
]);

// `completions.send` is absent: a Management key cannot run inference.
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
const ANONYMOUS: ReadonlySet<Capability> = new Set<Capability>(['models.catalog']);

export function capabilitiesFor(tier: CredentialTier | null | undefined): ReadonlySet<Capability> {
  if (tier === 'management') return MANAGEMENT;
  if (tier === 'regular') return REGULAR;
  return ANONYMOUS;
}

export function can(tier: CredentialTier | null | undefined, capability: Capability): boolean {
  return capabilitiesFor(tier).has(capability);
}

/**
 * Capabilities whose absence an upgrade to a Management key fixes.
 * `key.introspect`/`models.catalog`/`generation.detail` work with any key;
 * `completions.send` is the mirror case. Typing the copy record this way
 * makes a misspelled/new capability a compile error.
 */
export type GatedCapability = Exclude<
  Capability,
  'key.introspect' | 'models.catalog' | 'generation.detail' | 'completions.send'
>;

/**
 * Why a Management key is being asked for, per gated capability. The
 * `credits.balance` title is spec-verbatim (including "and history"). The
 * gate renders title then body together, so bodies explain the concrete
 * loss instead of restating the headline.
 */
export const MANAGEMENT_REQUIRED_COPY: Record<GatedCapability, { title: string; body: string }> = {
  'credits.balance': {
    title: 'Account balance and history need a Management key',
    body: 'OpenRouter only exposes total credits and total spend to Management API keys. A regular key can see its own usage and limits, but not the account balance behind it.',
  },
  'activity.rollup': {
    // Names the gated feature, not the screen (regular keys hold generation.detail).
    title: '30-day history needs a Management key',
    body: 'Your previous 30 completed days of requests by day, model and provider are only available to a Management key. A regular key cannot read them.',
  },
  'analytics.query': {
    title: 'Usage analytics needs a Management key',
    body: 'Spend over time and the per-model and per-key breakdowns behind it need a Management key. A regular key can see its own usage and limits and look up individual generations, but cannot read this account-wide analytics.',
  },
  'keys.manage': {
    title: 'Key management needs a Management key',
    body: 'Creating, editing and deleting keys for the whole account needs a Management key. A regular key can only be used, not changed from here.',
  },
  'byok.manage': {
    title: 'Bring-your-own-key needs a Management key',
    body: 'Adding a provider credential tells OpenRouter to use a key you hold with another provider. OpenRouter encrypts it and never shows it again. Managing those credentials needs a Management key.',
  },
  workspaces: {
    title: 'Workspaces need a Management key',
    body: 'Workspaces group keys and cap what each group can spend. Listing them and setting those caps needs a Management key.',
  },
  'organization.members': {
    title: 'Members need a Management key',
    body: 'Seeing who belongs to your organization, and what role each person has, needs a Management key.',
  },
  'guardrails.manage': {
    title: 'Guardrails need a Management key',
    body: 'Guardrails restrict which models, providers and data regions keys may use. Reading and changing them needs a Management key.',
  },
};

/**
 * The Management-gate card's two action labels. Keyed by action (not an
 * array) because they are not interchangeable. `ManagementGate` is the only reader.
 */
export const MANAGEMENT_REQUIRED_STATE = {
  actions: {
    createManagementKey: 'Create a Management key',
    pasteDifferentKey: 'Paste a Management key',
  },
} as const;
