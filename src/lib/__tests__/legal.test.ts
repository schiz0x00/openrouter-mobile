/**
 * Pins for `buildDataSummary`: every sentence must be true of the built
 * app. Covers logo hosts, platform (web vs native) and tier branches,
 * the hosted privacy policy and terms.
 */

import {
  buildDataSummary,
  legalUrls,
  openRouterKeyUrl,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
} from '../legal';

// Node globals used below, declared narrowly (the tsconfig restricts
// `types` to `jest`, so `@types/node` is not pulled in for this file).
declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as { readFileSync: (path: string, encoding: string) => string };
const nodePath = require('path') as { join: (...parts: string[]) => string };

/** Extracts a `## N.` section from whitespace-normalized policy text. */
function sectionOf(text: string, heading: string, nextHeading: string): string {
  const start = text.indexOf(heading);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(nextHeading, start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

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
    // Provider-list icon URLs are proxied like favicons; the https-only
    // bound and syntactic rejection (no DNS) are part of the disclosure.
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
    // Profile, preferences, and on-disk catalog/logo files.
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
    // Both tiers hold `generation.detail`: a looked-up generation can carry
    // stored prompt/completion, so no false "only usage and limits" clause.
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
    // The sessionStorage comparator is web-only; native never writes it.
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
    // On web the profile and public caches are memory-only; theme and
    // visibility preferences really are stored via AsyncStorage.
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
    // Web-only artifact: the sessionStorage SHA-256 comparator.
    expect(web).toContain('SHA-256');
    expect(web).toContain('sessionStorage');
    expect(web).toContain('never the key itself');
    expect(web).toContain('deleted when the copy is cleared or when all local data is deleted');
  });

  it('discloses the two cross-tab coordination keys on web, and not on native', () => {
    // The two cross-tab keys hold different values (nonce+timestamp vs
    // epoch-ms only), stated separately so neither claim is false.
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
    // Each web storage sentence is its own paragraph so the panel can be
    // skimmed by topic; the native branch stays one paragraph.
    const web = buildDataSummary(true);
    expect(web).toContain(
      'your theme and marketplace-visibility choices are stored on this device.\nThe public model catalog and provider logos are kept in memory only on the web — no account data.\nThe only credential-derived item ever written on web is a one-way SHA-256 hash of a copied key'
    );
    expect(web).toContain(
      'past its 60-second deadline.\nIt is deleted when the copy is cleared or when all local data is deleted.'
    );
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
    // Route-breaking characters must percent-encode.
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
    // Pasting the hosted URL used to yield `https://https://…//privacy`.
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
    expect(PRIVACY_POLICY_URL).toBe('');
    expect(TERMS_OF_SERVICE_URL).toBe('');
  });
});

/** Pins for hosted-policy claims the in-app summary cannot cover:
 * the visibility header on account and public requests, and the §6 wipe. */
describe('hosted privacy policy (app-store/privacy-policy.md)', () => {
  // Whitespace-normalized so a prose rewrap cannot break a pin.
  const policy = fs
    .readFileSync(nodePath.join(__dirname, '../../../app-store/privacy-policy.md'), 'utf8')
    .replace(/\s+/g, ' ');
  const section = (heading: string, nextHeading: string) => sectionOf(policy, heading, nextHeading);

  it('describes the conditional visibility header on account and public API requests', () => {
    const section3 = section('## 3.', '## 4.');
    expect(section3).toContain('account requests and public API requests');
    expect(section3).toContain('`X-OpenRouter-App-Visibility: hidden`');
    // The probe carries the attribution headers too.
    expect(section3).not.toContain('sends neither attribution header');
    expect(section3).toContain('The connect/verify probe sends the same two');
  });

  it('discloses provider-list icon URLs proxied like favicons, in step with buildDataSummary(false)', () => {
    // Pin the widened disclosure (short version + §3/§5/§9) so the in-app
    // summary, hosted policy, nutrition label and Data Safety cannot drift.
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
    // Clipboard promise is scoped to copies this app registered.
    expect(section6).toContain('copies of the key on the clipboard that this app registered');
    expect(section6).toContain('where it captured one, a copy of the connected key');
    expect(section6).toContain('which this app cannot identify, may remain');
    expect(section6).not.toContain('anything copied from the clipboard');
  });
});

/** Hosted-terms pins: §2.4/§2.5 storage scope and §7 clipboard scope. */
describe('hosted terms of service (app-store/terms-of-service.md)', () => {
  const terms = fs
    .readFileSync(nodePath.join(__dirname, '../../../app-store/terms-of-service.md'), 'utf8')
    .replace(/\s+/g, ' ');
  const section = (heading: string, nextHeading: string) => sectionOf(terms, heading, nextHeading);

  it('scopes the secure-store claim to iOS/Android and discloses the web build in §2.4/§2.5', () => {
    const section2 = section('## 2.', '## 3.');
    expect(section2).toContain(
      "On iOS and Android, the App stores your key in your device's secure store (iOS Keychain / Android Keystore)"
    );
    expect(section2).not.toContain('2.4 The App stores your key');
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
    // Disconnect restates the qualifier itself.
    expect(section7).toContain(
      'clearing copies of the key on the clipboard that this app registered, including, where it captured one, a copy of the connected key (a copy from elsewhere may remain — clear it from your clipboard app)'
    );
    expect(section7).not.toContain('any copies of the key on the clipboard');
  });

  it('scopes the authenticated-request claim to account requests', () => {
    const section3 = section('## 3.', '## 4.');
    expect(section3).toContain(
      "Every **account request** the App makes is a request **you** make, authenticated with **your** credential, against **OpenRouter's** servers."
    );
    expect(section3).not.toContain(
      'Every request the App makes is a request **you** make, authenticated with **your** credential'
    );
  });

  it('carves out logo requests and the unauthenticated public catalog reads, per Privacy Policy §3', () => {
    const section3 = section('## 3.', '## 4.');
    expect(section3).toContain(
      'Two kinds of request carry no key: logo requests, and the public catalog reads (models, model endpoints, providers), which are made unauthenticated.'
    );
  });
});
