/**
 * The in-app privacy summary (`buildDataSummary(isEphemeralStorage())` in
 * Settings; the native branch is `buildDataSummary(false)`) is shown when no
 * hosted privacy policy is configured, so every sentence in it has to be
 * true of the built app — including where lab logos come from. These tests
 * pin the logo disclosure so a future edit cannot quietly restore the old
 * "requests only to openrouter.ai" claim, which was false: favicons are
 * retrieved from Google's favicon service through OpenRouter's image-proxy
 * (see `src/lib/catalog/vendorLogos.ts`).
 *
 * They also pin the platform and tier branches: on web the vault is
 * memory-only, so a Keychain/Keystore claim there would contradict the
 * StorageFacts disclosure on the same screen; and balance/activity are
 * Management-key reads, not regular-key ones.
 */

import {
  buildDataSummary,
  legalUrls,
  openRouterKeyUrl,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
} from '../legal';

/**
 * This test runs in Jest's Node environment, where `fs`, `path` and
 * `__dirname` genuinely exist — but the app tsconfig restricts `types` to
 * `jest` (React Native code has no Node globals), so nothing declares them.
 * Rather than pull `@types/node` into the app typecheck for one drift-alarm
 * read of the hosted policy, the two globals actually used are declared here
 * with the narrow shapes the assertions need (the clipboard-plugin test's
 * pattern).
 */
declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as { readFileSync: (path: string, encoding: string) => string };
const nodePath = require('path') as { join: (...parts: string[]) => string };

describe('buildDataSummary (native branch)', () => {
  const DATA_SUMMARY = buildDataSummary(false);
  it('names the logo hosts instead of claiming openrouter.ai is the only destination', () => {
    expect(DATA_SUMMARY).toContain('openrouter.ai');
    expect(DATA_SUMMARY).toContain('image-proxy');
    expect(DATA_SUMMARY).toContain('t0.gstatic.com');
    expect(DATA_SUMMARY).toContain('faviconV2');
    expect(DATA_SUMMARY).not.toContain('requests only to openrouter.ai');
    expect(DATA_SUMMARY).not.toContain('makes requests only');
  });

  it('discloses the provider-list icon URLs fetched through the proxy', () => {
    // Arbitrary validated public https icon URLs from OpenRouter's provider
    // list are retained and fetched through the same image-proxy, so a
    // gstatic-only disclosure would be inaccurate. The https-only bound and
    // the syntactic client-side rejection of literal-IP/localhost/metadata-
    // host targets (no DNS resolution) are part of the disclosure, not a
    // detail to drop; the app must not claim private-network rejection.
    expect(DATA_SUMMARY).toContain(
      'public https lab/provider icon URLs from OpenRouter’s provider list'
    );
    expect(DATA_SUMMARY).toContain('through the same proxy');
    expect(DATA_SUMMARY).toContain(
      'literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host targets'
    );
    expect(DATA_SUMMARY).toContain('rejected by the app before fetching');
    expect(DATA_SUMMARY).toContain('(syntactic checks only, no DNS resolution)');
    expect(DATA_SUMMARY).toContain(
      'whether the proxy refuses targets resolving to private addresses is OpenRouter server behaviour not verified by the app'
    );
    expect(DATA_SUMMARY).not.toContain('private-network targets are rejected');
  });

  it('states that no account data or API key is sent to a logo host', () => {
    expect(DATA_SUMMARY).toContain('No account data or API key is sent to a logo host');
    expect(DATA_SUMMARY).toContain('never on logo requests');
    expect(DATA_SUMMARY).toContain('using only a lab’s public homepage URL');
  });

  it('covers every on-disk store the hosted policy §4 discloses', () => {
    // The AsyncStorage credential profile, the theme and app-visibility
    // preferences, and the on-disk public catalog/provider-icon files.
    expect(DATA_SUMMARY).toContain('label, type and account id are stored in this app’s storage');
    expect(DATA_SUMMARY).toContain('marketplace-visibility choices are stored alongside them');
    expect(DATA_SUMMARY).toContain('public model catalog and provider logos are cached');
  });

  it('qualifies balance and activity by key tier instead of asserting them for everyone', () => {
    expect(DATA_SUMMARY).toContain(
      'With a regular key the app reads that key’s usage and limits, the public catalog and endpoints, and a single generation record you look up by id'
    );
    expect(DATA_SUMMARY).toContain(
      'With a Management key it additionally reads your account balance, usage, activity and analytics'
    );
  });

  it('discloses the stored generation content a regular key can read, with no false "only" clause', () => {
    // Both tiers hold `generation.detail` (capabilities REGULAR/MANAGEMENT):
    // a looked-up generation carries its stored prompt/completion when
    // Input & Output Logging was on, so "reads only that key's usage and
    // limits, plus the public catalog" understated the most sensitive read.
    expect(DATA_SUMMARY).toContain('including its stored prompt and completion content');
    expect(DATA_SUMMARY).toContain('Input & Output Logging on when the request ran');
    expect(DATA_SUMMARY).not.toContain('reads only that key’s usage and limits');
    expect(DATA_SUMMARY).not.toContain('plus the public catalog');
  });

  it('enumerates the Management-key reads beyond balance and activity', () => {
    expect(DATA_SUMMARY).toContain('the list of keys on the account');
    expect(DATA_SUMMARY).toContain('BYOK credential metadata');
    expect(DATA_SUMMARY).toContain('workspaces and their budgets');
    expect(DATA_SUMMARY).toContain('organization members');
    expect(DATA_SUMMARY).toContain('guardrails and their assignments');
  });
});

describe('buildDataSummary platform branches', () => {
  it('claims keychain storage only where a secure store exists (native)', () => {
    const native = buildDataSummary(false);
    expect(native).toContain('secure keystore (iOS Keychain / Android Keystore)');
    expect(native).not.toContain('browsing session only');
    // The sessionStorage SHA-256 comparator is a web-only artifact; the
    // native build never writes it, so the disclosure must not claim it.
    expect(native).not.toContain('sessionStorage');
    expect(native).not.toContain('SHA-256');
  });

  it('says memory-only on web, where the vault cannot persist', () => {
    const web = buildDataSummary(true);
    expect(web).toContain('held in memory for this browsing session only');
    expect(web).toContain('the web build has no secure store');
    expect(web).not.toContain('Keychain');
    expect(web).not.toContain('Android Keystore');
    // The tier disclosure is platform-independent.
    expect(web).toContain('With a Management key it additionally reads your account balance');
    // The profile/public-cache half is not: on web the vault refuses to
    // persist the label, type and account id (memory mirror only, legacy
    // stored profile swept) and the public catalog/logos are memory-only
    // too, while theme/visibility preferences really are stored via
    // AsyncStorage.
    expect(web).toContain(
      'The key’s label, type and account id are kept in memory for this session only on the web'
    );
    expect(web).toContain(
      'your theme and marketplace-visibility choices are stored on this device'
    );
    expect(web).toContain(
      'The public model catalog and provider logos are kept in memory only on the web — no account data.'
    );
    expect(web).not.toContain('label, type and account id are stored in this app’s storage');
    expect(web).not.toContain('stored alongside them');
    expect(web).not.toContain('provider logos are cached');
    // The one credential-derived item ever written on web: a one-way
    // SHA-256 hash of a copied key (never the key itself) in sessionStorage,
    // kept only so the clipboard copy can be cleared after a reload, and
    // deleted when the copy is cleared or all local data is deleted.
    expect(web).toContain('SHA-256');
    expect(web).toContain('sessionStorage');
    expect(web).toContain('never the key itself');
    expect(web).toContain('deleted when the copy is cleared or when all local data is deleted');
  });

  it('discloses the two cross-tab coordination keys on web, and not on native', () => {
    // Sibling tabs learn of a wipe/disconnect through the vault tombstone
    // and the wipe sentinel in localStorage (both web-only): the cleared
    // tombstone holds a random nonce + timestamp, the wipe sentinel only an
    // epoch-ms string — never the key. The two values are stated separately
    // (mirroring the hosted policy §4), because the wipe key carries no
    // nonce: a reviewer inspecting localStorage would find the conflated
    // "a random nonce and timestamp" claim false of `or.credentialWipe.v1`.
    // Without this sentence the web disclosure claimed the sessionStorage
    // hash was the only thing written, which these two keys contradict.
    const web = buildDataSummary(true);
    expect(web).toContain(
      'Two cross-tab coordination keys may be present on web so other tabs learn of a wipe/disconnect: or.credentialCleared.v1 holds a random nonce and a timestamp, and or.credentialWipe.v1 holds an epoch-millisecond timestamp — never the key.'
    );
    const native = buildDataSummary(false);
    expect(native).not.toContain('or.credentialCleared.v1');
    expect(native).not.toContain('or.credentialWipe.v1');
    expect(native).not.toContain('cross-tab coordination');
  });

  it('breaks the web storage disclosure into separate paragraphs, not one caption block', () => {
    // Settings renders `split('\n')` lines as separate caption Texts; the
    // web storage half was a single 687-char paragraph (~15 wrapped lines at
    // phone width) with profile, preferences, caches and the sessionStorage
    // hash in one breath. Each sentence is now its own paragraph (wording
    // unchanged except the final `; it is deleted…` clause, now a sentence,
    // and the cross-tab sentence, which now separates the two keys' values),
    // so the panel can be skimmed by topic.
    const web = buildDataSummary(true);
    expect(web).toContain(
      'your theme and marketplace-visibility choices are stored on this device.\nThe public model catalog and provider logos are kept in memory only on the web — no account data.\nThe only credential-derived item ever written on web is a one-way SHA-256 hash of a copied key'
    );
    expect(web).toContain(
      'past its 60-second deadline.\nIt is deleted when the copy is cleared or when all local data is deleted.'
    );
    // No storage paragraph (the five split lines after the key paragraph,
    // the cross-tab sentence included) is the old unbroken block any more.
    for (const paragraph of web.split('\n').slice(1, 6)) {
      expect(paragraph.length).toBeLessThan(400);
    }
    // The native branch is untouched by the split.
    const native = buildDataSummary(false);
    expect(native).toContain(
      'stored alongside them. The public model catalog and provider logos are cached on this device — no account data.'
    );
  });

  it('claims a persisted profile only where the vault writes one (native)', () => {
    const native = buildDataSummary(false);
    expect(native).toContain('label, type and account id are stored in this app’s storage');
    expect(native).toContain('marketplace-visibility choices are stored alongside them');
    expect(native).not.toContain('never written to this device’s storage');
  });
});

describe('openRouterKeyUrl encoding', () => {
  it('percent-encodes route-breaking characters', () => {
    // A `#` or `/` in the hash would silently redirect the key-detail deep
    // link to a different route; `%` and space/unicode must encode too.
    expect(openRouterKeyUrl('a#b/c%d e')).toBe('https://openrouter.ai/keys/a%23b%2Fc%25d%20e');
    expect(openRouterKeyUrl('ünïcode')).toBe(
      `https://openrouter.ai/keys/${encodeURIComponent('ünïcode')}`
    );
    expect(openRouterKeyUrl('plainhash123')).toBe('https://openrouter.ai/keys/plainhash123');
  });
});

describe('legalUrls (configured-domain branch)', () => {
  it('builds privacy and terms URLs for a configured domain', () => {
    expect(legalUrls('example.com')).toEqual({
      privacy: 'https://example.com/privacy',
      terms: 'https://example.com/terms',
    });
  });

  it('normalises pasted schemes, trailing slashes and paths to the bare hostname', () => {
    // The realistic developer mistake: pasting the hosted URL (scheme and
    // all) into LEGAL_DOMAIN used to yield `https://https://…//privacy`.
    const expected = {
      privacy: 'https://example.com/privacy',
      terms: 'https://example.com/terms',
    };
    expect(legalUrls('https://example.com/')).toEqual(expected);
    expect(legalUrls('example.com/')).toEqual(expected);
    expect(legalUrls('http://example.com')).toEqual(expected);
    expect(legalUrls('https://example.com/privacy')).toEqual(expected);
    expect(legalUrls('  HTTPS://Example.COM/terms  ')).toEqual(expected);
  });

  it('returns empty URLs (the in-app fallback) for anything that is not a bare hostname', () => {
    const empty = { privacy: '', terms: '' };
    expect(legalUrls('not a domain')).toEqual(empty);
    expect(legalUrls('garbage-with-spaces')).toEqual(empty);
    expect(legalUrls('exam ple.com')).toEqual(empty);
    expect(legalUrls('https://https://example.com')).toEqual(empty);
    expect(legalUrls('https://')).toEqual(empty);
    expect(legalUrls('example.com:8080')).toEqual(empty);
    expect(legalUrls('127.0.0.1')).toEqual(empty);
  });

  it('returns empty URLs while no domain is configured', () => {
    expect(legalUrls('')).toEqual({ privacy: '', terms: '' });
    // The shipping configuration: LEGAL_DOMAIN is unset, so Settings shows
    // the in-app summary rather than these (empty) URLs.
    expect(PRIVACY_POLICY_URL).toBe('');
    expect(TERMS_OF_SERVICE_URL).toBe('');
  });
});

/**
 * The hosted policy (`app-store/privacy-policy.md`) makes two wire/storage
 * claims the in-app summary cannot cover, and both drift silently: the
 * conditional visibility header rides every client request (account *and*
 * public — `attempt()` in `lib/api/client.ts` attaches it before any auth
 * branch, and the connect probe sends it too), and the §6 complete wipe
 * clears the clipboard copy, the on-disk public catalog, the expo-image
 * logo disk cache and the marketplace-visibility preference, exactly as
 * the in-app delete sheet promises. Pinning the section text keeps a
 * future tidy-up from re-scoping either claim back to "account requests".
 */
describe('hosted privacy policy (app-store/privacy-policy.md)', () => {
  // Whitespace-normalized so a prose rewrap cannot break (or silently
  // weaken) a pin: phrases are matched as sentences, not as line layouts.
  const policy = fs
    .readFileSync(nodePath.join(__dirname, '../../../app-store/privacy-policy.md'), 'utf8')
    .replace(/\s+/g, ' ');
  const section = (heading: string, nextHeading: string): string => {
    const start = policy.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = policy.indexOf(nextHeading, start);
    expect(end).toBeGreaterThan(start);
    return policy.slice(start, end);
  };

  it('describes the conditional visibility header on account and public API requests', () => {
    const section3 = section('## 3.', '## 4.');
    expect(section3).toContain('account requests and public API requests');
    expect(section3).toContain('`X-OpenRouter-App-Visibility: hidden`');
    // The probe carries the attribution headers too; the old sentence
    // claiming it sent neither was false of the shipped probe.
    expect(section3).not.toContain('sends neither attribution header');
    expect(section3).toContain('The connect/verify probe sends the same two');
  });

  it('discloses provider-list icon URLs proxied like favicons, in step with buildDataSummary(false)', () => {
    // The hosted policy used to claim the only other recipient was Google's
    // favicon service, reached only with a homepage URL — while the app also
    // sends arbitrary public https lab/provider icon URLs from OpenRouter's
    // provider list through the same image-proxy. Pin the widened disclosure
    // in the short version and §3/§5/§9 so the four documents (in-app
    // summary, hosted policy, nutrition label, Data Safety) cannot drift
    // independently again.
    const shortVersion = section('## The short version', '## 1.');
    const section3 = section('## 3.', '## 4.');
    const section5 = section('## 5.', '## 6.');
    const section9 = section('## 9.', '## 10.');
    for (const text of [shortVersion, section3, section5, section9]) {
      expect(text).toContain('public https lab/provider icon URLs from OpenRouter');
      expect(text).toContain('public https icon URLs are proxied');
      expect(text).toContain(
        'literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host targets'
      );
      expect(text).toContain('rejected by the app before fetching');
      expect(text).toContain('(syntactic checks only, no DNS resolution)');
      expect(text).not.toContain('private-network targets are rejected');
    }
    expect(shortVersion).toContain('No account data or API key is sent on a logo request');
    expect(section3).toContain("Google's faviconV2 service on `t0.gstatic.com`");
    expect(section3).toContain("using only the lab's public homepage URL");
    expect(section5).not.toContain(
      "The one other recipient of anything from this app is Google's favicon service"
    );
    expect(section9).toContain("Google's `t0.gstatic.com` faviconV2 service");
    expect(section9).toContain("using only a lab's public homepage URL");
  });

  it('lists the clipboard, catalog, logo cache and visibility reset in the §6 complete wipe', () => {
    const section6 = section('## 6.', '## 7.');
    expect(section6).toContain('copies of the key on the clipboard');
    expect(section6).toContain('public catalog files held on disk');
    expect(section6).toContain('lab-logo disk cache (expo-image)');
    expect(section6).toContain('marketplace-visibility preference');
    // The clipboard promise is scoped to copies this app registered (in
    // step with the Settings delete sheet and its capture-compare clear):
    // a copy made some other way, which the app cannot identify, is not
    // promised away — for the wipe and for Disconnect alike.
    expect(section6).toContain('copies of the key on the clipboard that this app registered');
    expect(section6).toContain('where it captured one, a copy of the connected key');
    expect(section6).toContain('which this app cannot identify, may remain');
    expect(section6).not.toContain('anything copied from the clipboard');
  });
});

/**
 * The hosted Terms (`app-store/terms-of-service.md`) must not overclaim in
 * the two places the privacy policy already qualifies: §2.4/§2.5 storage
 * (there is no secure store on web — the key is memory-only for the browsing
 * session) and §7 clipboard deletion (only copies this app registered are
 * cleared; a copy from elsewhere may remain). Whitespace-normalised like the
 * privacy-policy pins above.
 */
describe('hosted terms of service (app-store/terms-of-service.md)', () => {
  const terms = fs
    .readFileSync(nodePath.join(__dirname, '../../../app-store/terms-of-service.md'), 'utf8')
    .replace(/\s+/g, ' ');
  const section = (heading: string, nextHeading: string): string => {
    const start = terms.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = terms.indexOf(nextHeading, start);
    expect(end).toBeGreaterThan(start);
    return terms.slice(start, end);
  };

  it('scopes the secure-store claim to iOS/Android and discloses the web build in §2.4/§2.5', () => {
    const section2 = section('## 2.', '## 3.');
    expect(section2).toContain(
      "On iOS and Android, the App stores your key in your device's secure store (iOS Keychain / Android Keystore)"
    );
    expect(section2).not.toContain('2.4 The App stores your key');
    // Mirrors privacy-policy.md §4's web paragraph: no secure store, the app
    // refuses to persist, memory for the browsing session only, and any
    // script on the page could read it there.
    expect(section2).toContain('The web build is different: there is no system secure store');
    expect(section2).toContain(
      'refuses to persist your key at all and holds it in memory for that browsing session only'
    );
    expect(section2).toContain('any script on the page could read it there');
    expect(section2).toContain(
      'On iOS and Android, the key is protected by the platform keychain and the device lock, and nothing more.'
    );
    expect(section2).toContain('On the web build neither protects it');
    expect(section2).not.toContain(
      'The key is protected by the platform keychain and the device lock, and nothing more.'
    );
  });

  it('scopes §7 wipe and Disconnect clipboard promises to registered copies', () => {
    const section7 = section('## 7.', '## 8.');
    expect(section7).toContain(
      'copies of the key on the clipboard that this app registered — including, where it captured one, a copy of the connected key'
    );
    expect(section7).toContain(
      'A copy still on your clipboard from elsewhere, which this app cannot identify, may remain — clear it from your clipboard app'
    );
    // Disconnect restates the qualifier itself rather than inheriting "does
    // the same" from the wipe sentence.
    expect(section7).toContain(
      'clearing copies of the key on the clipboard that this app registered, including, where it captured one, a copy of the connected key (a copy from elsewhere may remain — clear it from your clipboard app)'
    );
    expect(section7).not.toContain('any copies of the key on the clipboard');
  });
});
