/**
 * The in-app privacy summary (`DATA_SUMMARY`) is shown in Settings when no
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
  DATA_SUMMARY,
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

describe('DATA_SUMMARY', () => {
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
    // the client-side rejection of literal-IP/localhost/private targets are
    // part of the disclosure, not a detail to drop.
    expect(DATA_SUMMARY).toContain(
      'public https lab/provider icon URLs from OpenRouter’s provider list'
    );
    expect(DATA_SUMMARY).toContain('through the same proxy');
    expect(DATA_SUMMARY).toContain('literal-IP, localhost and private-network targets');
    expect(DATA_SUMMARY).toContain('rejected by the app before fetching');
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
      'With a Management key the app reads your balance, usage and activity; with a regular key it reads only that key’s usage and limits'
    );
  });
});

describe('buildDataSummary platform branches', () => {
  it('claims keychain storage only where a secure store exists (native)', () => {
    const native = buildDataSummary(false);
    expect(native).toContain('secure keystore (iOS Keychain / Android Keystore)');
    expect(native).not.toContain('browsing session only');
  });

  it('says memory-only on web, where the vault cannot persist', () => {
    const web = buildDataSummary(true);
    expect(web).toContain('held in memory for this browsing session only');
    expect(web).toContain('the web build has no secure store');
    expect(web).not.toContain('Keychain');
    expect(web).not.toContain('Android Keystore');
    // The tier and store disclosures are platform-independent.
    expect(web).toContain('With a Management key the app reads your balance');
    expect(web).toContain('public model catalog and provider logos are cached');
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

  it('lists the clipboard, catalog, logo cache and visibility reset in the §6 complete wipe', () => {
    const section6 = section('## 6.', '## 7.');
    expect(section6).toContain('copies of the key on the clipboard');
    expect(section6).toContain('public catalog files held on disk');
    expect(section6).toContain('lab-logo disk cache (expo-image)');
    expect(section6).toContain('marketplace-visibility preference');
  });
});
