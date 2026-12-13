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

import { Platform } from 'react-native';

const LEGAL_DOMAIN = '';

/** `true` once a developer has hosted the policies and set LEGAL_DOMAIN. */
export const isLegalConfigured = LEGAL_DOMAIN.length > 0;

export function legalUrls(domain: string): { privacy: string; terms: string } {
  if (!domain) return { privacy: '', terms: '' };
  return { privacy: `https://${domain}/privacy`, terms: `https://${domain}/terms` };
}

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
 * Android Keystore storage would contradict the disclosure directly above
 * this panel; and balance/activity are Management-key reads only, so the
 * sentence names the tier each half applies to instead of asserting both
 * for every reader, including the no-key user who sees the same panel.
 *
 * Exported as a builder so both platform branches are testable — the
 * module-level constant below can only ever take one of them in a given
 * build.
 */
export function buildDataSummary(ephemeralStorage: boolean): string {
  return [
    ephemeralStorage
      ? 'Your API key is held in memory for this browsing session only — the web build has no secure store. It is sent only to openrouter.ai to authenticate your account requests — never on logo requests — and never written to a log.'
      : 'Your API key is stored in this device’s secure keystore (iOS Keychain / Android Keystore). It is sent only to openrouter.ai to authenticate your account requests — never on logo requests — and never written to a log.',
    'The key’s label, type and account id are stored in this app’s storage on this device; your theme and marketplace-visibility choices are stored alongside them. The public model catalog and provider logos are cached on this device — no account data.',
    'With a Management key the app reads your balance, usage and activity; with a regular key it reads only that key’s usage and limits, plus the public catalog.',
    'Lab logos are fetched from openrouter.ai: hosted icons directly, favicons through its image-proxy (which retrieves them from Google’s t0.gstatic.com faviconV2 service using only a lab’s public homepage URL), and public https lab/provider icon URLs from OpenRouter’s provider list through the same proxy. Only public https icon URLs are proxied — literal-IP, localhost and private-network targets are rejected by the app before fetching. No account data or API key is sent to a logo host.',
    'The app embeds no analytics, no crash reporting, no advertising, and no third-party tracking.',
    'Your OpenRouter account, usage and billing are governed by OpenRouter’s own terms and privacy policy, not this app’s.',
  ].join('\n');
}

export const DATA_SUMMARY = buildDataSummary(Platform.OS === 'web');
