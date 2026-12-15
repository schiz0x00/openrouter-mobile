/**
 * Legal and attribution. The privacy policy must be in the app (App
 * Store Guideline 5.1.1(i)), and this independent client must state its
 * non-affiliation in-app. `LEGAL_DOMAIN` is empty until a developer
 * hosts the policies; `isLegalConfigured` then drives the in-app
 * summary fallback instead of a dead link.
 */

const LEGAL_DOMAIN = '';

/**
 * Normalises a supplied domain to a bare hostname, or `''` if it is not
 * one: trim, lowercase, strip one scheme and any path/query/fragment,
 * then validate labels (no IP literals or ports).
 */
function normalizeLegalDomain(domain: string): string {
  const trimmed = domain.trim().toLowerCase();
  if (!trimmed) return '';
  const withoutScheme = trimmed.replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\//, '');
  const [hostPart] = withoutScheme.split(/[/?#]/);
  // Drop exactly one trailing dot (a valid FQDN spelling).
  const host = hostPart?.replace(/\.$/, '') ?? '';
  if (!host || host.length > 253) return '';
  const labels = host.split('.');
  if (labels.length < 2) return '';
  const labelPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  if (!labels.every((label) => label.length >= 1 && label.length <= 63 && labelPattern.test(label)))
    return '';
  const topLabel = labels[labels.length - 1] ?? '';
  if (!/[a-z]/.test(topLabel)) return '';
  return host;
}

export function legalUrls(domain: string): { privacy: string; terms: string } {
  const host = normalizeLegalDomain(domain);
  if (!host) return { privacy: '', terms: '' };
  return { privacy: `https://${host}/privacy`, terms: `https://${host}/terms` };
}

/**
 * True once `LEGAL_DOMAIN` is a valid bare hostname. Derived from the
 * normalised URLs so garbage config falls back to the in-app summary.
 */
export const isLegalConfigured = legalUrls(LEGAL_DOMAIN).privacy.length > 0;

export const PRIVACY_POLICY_URL = legalUrls(LEGAL_DOMAIN).privacy;
export const TERMS_OF_SERVICE_URL = legalUrls(LEGAL_DOMAIN).terms;

/**
 * Deep link to one key's page. Takes the `hash`, not the redacted
 * `label` (not a route parameter). Percent-encoded: the hash comes from
 * a response this app does not own, and `/`/`#` would route elsewhere.
 */
export function openRouterKeyUrl(hash: string): string {
  return `https://openrouter.ai/keys/${encodeURIComponent(hash)}`;
}

/** One-line non-affiliation statement, shown on the About screen. */
export const AFFILIATION_NOTICE =
  'OpenRouter Mobile is an independent, unofficial client. It is not affiliated with, endorsed by, or published by OpenRouter. The OpenRouter name and trademarks belong to OpenRouter.';

/**
 * What the app does with the credential, in the user's own terms. Shown on
 * the About screen; keep in sync with `app-store/privacy-policy.md` §4.
 * Platform- and tier-aware: on web (`ephemeralStorage`) the vault is
 * memory-only, so no Keychain/Keystore or persisted-profile claim is made.
 */
export function buildDataSummary(ephemeralStorage: boolean): string {
  return [
    ephemeralStorage
      ? 'Your API key is held in memory for this browsing session only — the web build has no secure store. It is sent only to openrouter.ai to authenticate your account requests — never on logo requests — and never written to a log.'
      : 'Your API key is stored in this device’s secure keystore (iOS Keychain / Android Keystore). It is sent only to openrouter.ai to authenticate your account requests — never on logo requests — and never written to a log.',
    ...(ephemeralStorage
      ? [
          'The key’s label, type and account id are kept in memory for this session only on the web; your theme and marketplace-visibility choices are stored on this device.',
          'The public model catalog and provider logos are kept in memory only on the web — no account data.',
          'The only credential-derived item ever written on web is a one-way SHA-256 hash of a copied key (amounts copied from figures on this screen are never hashed to storage — they are covered only in memory for 60 seconds) — never the key itself — kept in sessionStorage solely so the clipboard copy can be cleared after a reload past its 60-second deadline.',
          'It is deleted when the copy is cleared or when all local data is deleted.',
          'Two cross-tab coordination keys may be present on web so other tabs learn of a wipe/disconnect: or.credentialCleared.v1 holds a random nonce and a timestamp, and or.credentialWipe.v1 holds an epoch-millisecond timestamp — never the key.',
        ]
      : [
          'The key’s label, type and account id are stored in this app’s storage on this device; your theme and marketplace-visibility choices are stored alongside them. The public model catalog and provider logos are cached on this device — no account data.',
        ]),
    'With a regular key the app reads that key’s usage and limits, the public catalog and endpoints, and a single generation record you look up by id — including its stored prompt and completion content where OpenRouter stored it (Input & Output Logging on when the request ran). With a Management key it additionally reads your account balance, usage, activity and analytics, the list of keys on the account, BYOK credential metadata, workspaces and their budgets, organization members, and guardrails and their assignments.',
    'Lab logos are fetched from openrouter.ai: hosted icons directly, favicons through its image-proxy (which retrieves them from Google’s t0.gstatic.com faviconV2 service using only a lab’s public homepage URL), and public https lab/provider icon URLs from OpenRouter’s provider list through the same proxy. Only public https icon URLs are proxied — literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host targets are rejected by the app before fetching (syntactic checks only, no DNS resolution); whether the proxy refuses targets resolving to private addresses is OpenRouter server behaviour not verified by the app. No account data or API key is sent to a logo host.',
    'The app embeds no analytics, no crash reporting, no advertising, and no third-party tracking.',
    'Your OpenRouter account, usage and billing are governed by OpenRouter’s own terms and privacy policy, not this app’s.',
  ].join('\n');
}
