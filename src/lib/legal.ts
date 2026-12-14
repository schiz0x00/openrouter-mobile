/**
 * Legal and attribution.
 *
 * Two hard requirements meet here.
 *
 * **App Store Review Guideline 5.1.1(i)** requires the privacy policy to be
 * *in the app*, not only on a website. So the policy is surfaced on the
 * Settings screen, and this module is where its URL lives.
 *
 * **Non-affiliation.** This is an independent client, not OpenRouter's own
 * app. That matters for two reasons: the store listing must not read as if
 * OpenRouter published it, and the app populates OpenRouter's own app-ranking
 * surface via `HTTP-Referer`. The disclosure is therefore stated in the app
 * itself, not only in the listing, so it cannot be separated from the product.
 *
 * `LEGAL_DOMAIN` is the one thing a developer must own. It is empty here on
 * purpose: shipping a placeholder that 404s is a guaranteed review rejection,
 * and shipping a link to someone else's domain would be worse. `isLegalConfigured`
 * drives an in-app fallback that shows the policy's substance rather than a
 * dead link, so the app is honest about the gap instead of hiding it.
 */

const LEGAL_DOMAIN = '';

/**
 * Normalises a developer-supplied legal domain to a bare hostname, or `''`
 * when what was supplied is not one.
 *
 * The realistic input is a paste, and pastes arrive as
 * `https://example.com`, `example.com/`, or a full policy URL copied from a
 * browser. Interpolating any of those verbatim produced
 * `https://https://example.com//privacy` — a configured-looking domain whose
 * rows never open. So: trim, lowercase, strip one leading scheme and any
 * path/query/fragment, then validate what remains as a bare hostname (at
 * least two labels of letters/digits/hyphens, no leading/trailing hyphen per
 * label, a non-numeric final label — which also rejects IP literals and
 * ports). Anything else returns `''`, which callers treat as "not
 * configured" and fall back to the in-app summary.
 */
function normalizeLegalDomain(domain: string): string {
  const trimmed = domain.trim().toLowerCase();
  if (!trimmed) return '';
  const withoutScheme = trimmed.replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\//, '');
  const [hostPart] = withoutScheme.split(/[/?#]/);
  // A trailing dot is a valid FQDN spelling of the same host; drop exactly
  // one so `example.com.` normalises rather than failing validation.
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
 * `true` once a developer has hosted the policies and set a *valid*
 * LEGAL_DOMAIN. Derived from the normalised URLs, not the raw constant, so
 * a garbage value (spaces, a double scheme, a port) falls back to the
 * in-app summary instead of flipping Settings to external rows that open
 * nothing.
 */
export const isLegalConfigured = legalUrls(LEGAL_DOMAIN).privacy.length > 0;

export const PRIVACY_POLICY_URL = legalUrls(LEGAL_DOMAIN).privacy;
export const TERMS_OF_SERVICE_URL = legalUrls(LEGAL_DOMAIN).terms;

/**
 * The deep link to **one** key's page, `https://openrouter.ai/keys/<hash>` —
 * what spec §7.2 (Keys) calls for, and the only way out of the app for a user
 * who wants to look at a key rather than a list.
 *
 * The keys *list* URL is not here: it lives in `lib/api/capabilities.ts` beside
 * `MANAGEMENT_KEYS_URL`, because the two are read together. This module used to
 * carry a second copy of it (`OPENROUTER_KEYS_URL`) that nothing read and that
 * existed only to drift from the one every screen actually opens.
 *
 * Takes the `hash`, not the redacted `label`: `label` is `sk-or-v1-0e6…1c96` on
 * the management-surface record and is not a route parameter, so building the
 * link from it produced a 404 on the one screen whose entire job is getting the
 * user to the right key.
 *
 * The hash is percent-encoded. It is documented as 64 lowercase hex — a
 * conservative charset for a URL — but it arrives from a response this app does
 * not own, and a `#` or `/` in it would otherwise redirect the link to a
 * different route entirely, silently, on the screen that exists to open the
 * right one.
 */
export function openRouterKeyUrl(hash: string): string {
  return `https://openrouter.ai/keys/${encodeURIComponent(hash)}`;
}

/**
 * The one-line relationship statement. Shown on the About screen and in the
 * store listing. It is a factual disclaimer of affiliation, not marketing.
 */
export const AFFILIATION_NOTICE =
  'OpenRouter Mobile is an independent, unofficial client. It is not affiliated with, endorsed by, or published by OpenRouter. The OpenRouter name and trademarks belong to OpenRouter.';

/**
 * What this app does with the credential, in the user's own terms. Shown on
 * the About screen so it travels with the app rather than living only in a
 * document the user has to find.
 *
 * Keep in sync with `app-store/privacy-policy.md` §4 (including the
 * `or.appVisibility.v1` marketplace-visibility row and the web paragraph).
 *
 * Platform- and tier-aware, like Settings' StorageFacts: on web the vault is
 * memory-only (`vault.secureStore()` is null there), so claiming Keychain /
 * Android Keystore storage — or a persisted label/type/account-id profile,
 * which the web vault also refuses to write — would contradict the disclosure
 * directly above this panel; the theme/visibility half of that sentence stays
 * platform-independent because those preferences *are* stored on web. And
 * the reads are tier-scoped exhaustively: a regular key reads its own
 * usage/limits, the public catalog/endpoints, *and* single generation
 * records by id including any stored prompt/completion content (both tiers
 * hold `generation.detail`), while balance/activity/analytics, the key list,
 * BYOK metadata, workspaces/budgets, organization members and guardrails are
 * the Management-key additions. An "only usage and limits" clause for the
 * regular tier would be false of the app's own Activity screen.
 *
 * Exported as a builder (rather than a module-level constant) so both
 * branches are testable and Settings can pass the vault's
 * `isEphemeralStorage()` (`secureStore() === null`) rather than a
 * `Platform.OS` guess, which would misdisclose native builds lacking a
 * secure store.
 */
export function buildDataSummary(ephemeralStorage: boolean): string {
  return [
    ephemeralStorage
      ? 'Your API key is held in memory for this browsing session only — the web build has no secure store. It is sent only to openrouter.ai to authenticate your account requests — never on logo requests — and never written to a log.'
      : 'Your API key is stored in this device’s secure keystore (iOS Keychain / Android Keystore). It is sent only to openrouter.ai to authenticate your account requests — never on logo requests — and never written to a log.',
    // The web storage disclosure is several sentences that were one 687-char
    // paragraph — an unbroken ~15-line caption block in the Settings panel
    // (`split('\n')`). It is now separate paragraphs, one sentence each (the
    // final `; it is deleted…` clause becomes its own sentence), same words,
    // so a reviewer can skim profile vs. preferences vs. caches vs. the
    // sessionStorage hash. Native stays one paragraph: its two sentences are
    // short enough to read as a block.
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
