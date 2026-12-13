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

/** `true` once a developer has hosted the policies and set LEGAL_DOMAIN. */
export const isLegalConfigured = LEGAL_DOMAIN.length > 0;

function url(path: string): string {
  return `https://${LEGAL_DOMAIN}/${path}`;
}

export const PRIVACY_POLICY_URL = isLegalConfigured ? url('privacy') : '';
export const TERMS_OF_SERVICE_URL = isLegalConfigured ? url('terms') : '';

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
 */
export const DATA_SUMMARY = [
  'Your API key is stored in this device’s secure keystore (iOS Keychain / Android Keystore). It is sent only to openrouter.ai to authenticate your account requests — never on logo requests — and never written to a log.',
  'Lab logos are fetched from openrouter.ai: hosted icons directly, and favicons through its image-proxy, which retrieves them from Google’s t0.gstatic.com faviconV2 service using only a lab’s public homepage URL. No account data or API key is sent to a logo host.',
  'The app embeds no analytics, no crash reporting, no advertising, and no third-party tracking.',
  'Your OpenRouter account, usage and billing are governed by OpenRouter’s own terms and privacy policy, not this app’s.',
].join('\n');
