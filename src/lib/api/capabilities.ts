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
/**
 * §6.9's 403 row asks for "a full-width explanatory card with a docs link".
 * This is the docs page the two actions are only half of: the buttons get the
 * user out of the state, the docs tell them whether they want to be in it.
 * Kept beside `MANAGEMENT_KEYS_URL` because the two are read together and the
 * URL is the one the capability matrix above cites as its source.
 */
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
 * The strict model-id validity check, mirroring `isSafeIdentifier` in
 * `./openrouter` exactly: a bounded plain identifier — never whitespace,
 * control, BiDi, backslash, `%`, `#` or `?` — with no empty or dot segment.
 * Mirrored rather than imported because this module is a leaf (UI and state
 * primitives import its copy and constants, and its unit suite runs without
 * the API-layer mock): the agreement is pinned by tests feeding both checks
 * the same invalid corpus (`__tests__/capabilities.test.ts` here,
 * `__tests__/openrouterModelId.test.ts` there).
 */
/**
 * Whether a string is well-formed UTF-16 (no unpaired surrogates), mirroring
 * `isWellFormedString` in `app/(tabs)/models.tsx`: a lone surrogate passes
 * every character-class check below, then throws `URIError: URI malformed`
 * the first time anything percent-encodes it (`encodeURIComponent` here, the
 * router/link builders elsewhere), so it must be refused up front rather
 * than only caught at encode time. `String.prototype.isWellFormed` (ES2024)
 * where the engine has it, surrogate-pair scan as the older-Hermes fallback.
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
 * The public model page for an `author/slug` id, segment-encoded (mirroring
 * `encodeModelId` in `lib/api/openrouter.ts`): the canonical frontend URL is
 * `openrouter.ai/{author}/{slug}`, verified live (301 from `/models/…`).
 *
 * Returns `null` — the caller disables the link — for any id the strict
 * fetch encoders would refuse, rather than silently filtering empty/dot
 * segments and rewriting it to a *different* model's path: `a//b` must not
 * become `openrouter.ai/a/b`, and `../..` must not become a bare
 * `openrouter.ai/` root link wearing a model link's label.
 */
export function modelPageUrl(modelId: string): string | null {
  if (!isSafeModelId(modelId)) return null;
  try {
    const segments = modelId.split('/').map((part) => encodeURIComponent(part));
    return `https://openrouter.ai/${segments.join('/')}`;
  } catch {
    // Defence in depth behind the well-formedness check above: an engine
    // whose `encodeURIComponent` still rejects some ill-formed segment must
    // degrade to a disabled link, never throw on render.
    return null;
  }
}
/** §7.2's Settings deep links: privacy posture and notification preferences. */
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
  /**
   * `GET /api/v1/organization/members`. Management only. The endpoint wrapper
   * is `fetchOrganizationMembers`, and the screen that gates on it is
   * `app/members.tsx`.
   */
  | 'organization.members'
  /**
   * `GET/POST/PATCH/DELETE /api/v1/workspaces[/{id}]`, the per-workspace
   * budget routes, and the workspace member routes. Management only.
   */
  | 'workspaces'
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
 * Capabilities a `ManagementGate` can ever be rendered for: the ones whose absence
 * is fixed by *upgrading the credential*. `key.introspect`, `models.catalog`
 * and `generation.detail` work with any key, and `completions.send` is the
 * mirror case — a Management key lacks it, and no screen would be fixed by
 * asking for a Management key instead.
 *
 * Typing the record this way means a misspelled or newly-added capability is a
 * compile error rather than a gate that silently renders nothing.
 */
export type GatedCapability = Exclude<
  Capability,
  'key.introspect' | 'models.catalog' | 'generation.detail' | 'completions.send'
>;

/**
 * A short, screen-level summary of why a Management key is being asked for.
 *
 * Two entries are quoted from the spec rather than paraphrased, because for
 * them the spec names the exact string and a paraphrase is a different
 * sentence:
 *
 *   - `credits.balance` is the Overview screen's line verbatim: §7.2 specifies
 *     *"Account balance and history need a Management key."* — including the
 *     "and history", which is the part that tells the user the credit-history
 *     half of what they are looking at is missing too. A title reading only
 *     "Account balance needs a Management key" promises the balance and leaves
 *     the user waiting for history that will never arrive.
 *   - `analytics.query`'s headline carries the §6.9 requirement ("Usage
 *     analytics needs a Management key"); its body deliberately does not
 *     repeat that sentence. The gate renders title then body together, so an
 *     opening restatement would say the same thing twice in a row — the body
 *     instead states concretely what a regular key cannot see.
 *
 * The rest are written here. §7.2 gives no per-screen unavailable-data copy for
 * the keys, BYOK, workspaces, members or guardrails screens, so there is
 * nothing to contradict.
 */
export const MANAGEMENT_REQUIRED_COPY: Record<GatedCapability, { title: string; body: string }> = {
  'credits.balance': {
    title: 'Account balance and history need a Management key',
    body: 'OpenRouter only exposes total credits and total spend to Management API keys. A regular key can see its own usage and limits, but not the account balance behind it.',
  },
  'activity.rollup': {
    // Names the gated feature, not the screen: regular keys hold
    // `generation.detail`, so the lookup above this gate works for them —
    // "Activity needs a Management key" contradicted it.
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
 * The §6.9 onboarding state's **action labels**, and nothing else.
 *
 * §6.9 requires the 403-from-a-regular-key case to be *not an error* — a
 * full-width explanatory card with a docs link rather than an error card with
 * different words — and to carry exactly two actions. Those two labels live
 * here, beside `MANAGEMENT_REQUIRED_COPY`, rather than being invented per
 * screen: a screen that offers only one of them leaves the other user with no
 * route out of a state they cannot leave on their own.
 *
 * The analytics headline in `MANAGEMENT_REQUIRED_COPY['analytics.query']`
 * carries the requirement; its body explains the concrete loss instead of
 * repeating the headline, since the gate renders both together.
 *
 * Keyed by action rather than held in an array because the two are *not*
 * interchangeable: one opens OpenRouter's Management-key page and the other
 * opens this app's key-entry screen, and an array invites a caller to take
 * `actions[0]` for one and `actions[1]` for the other. `ManagementGate` is the only
 * reader, and it is the only place either string should be used.
 */
export const MANAGEMENT_REQUIRED_STATE = {
  actions: {
    createManagementKey: 'Create a Management key',
    pasteDifferentKey: 'Paste a Management key',
  },
} as const;
