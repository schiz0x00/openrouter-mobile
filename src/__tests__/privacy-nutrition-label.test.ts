/**
 * `app-store/privacy-nutrition-label.md` is the literal App Store Connect
 * App Privacy declaration, so every factual sentence in it has to stay true
 * of the built app. These tests are the drift alarm for the claims that
 * changed most recently:
 *
 *   - the marketplace-visibility preference really is persisted under
 *     `or.appVisibility.v1` with the literal `'hidden'` value
 *     (`src/lib/storage/preferences.ts`), really is reset to off by
 *     Settings → Disconnect (`src/app/(tabs)/settings.tsx`), and really is
 *     swept only by the full wipe — so the label's storage table and
 *     Disconnect paragraph cannot quietly go stale;
 *   - `no-console` really is error-grade in app code with `warn`/`error`
 *     allowed and the rule off only in scripts and tests
 *     (`eslint.config.js`), so "Nothing is logged" keeps its evidence;
 *   - lab/provider logos really do include public https icon URLs from
 *     OpenRouter's provider list fetched through the same `image-proxy`
 *     as favicons (`src/lib/catalog/vendorLogos.ts`), with literal-IP,
 *     localhost and private-network targets rejected before fetching —
 *     in all three places the label describes the proxy, not just one.
 *
 * This test runs in Jest's Node environment, where `fs`, `__dirname` and
 * `require` genuinely exist — but the app tsconfig restricts `types` to
 * `jest` (React Native code has no Node globals), so nothing declares
 * them. Following `clipboard-sensitive-plugin.test.ts`, the two globals
 * actually used are declared here with the narrow shapes the assertions
 * need, rather than pulling `@types/node` into the app typecheck.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');

const label = read('../../app-store/privacy-nutrition-label.md');
/** The label is hard-wrapped prose; phrase checks run on collapsed whitespace. */
const normalized = label.replace(/\s+/g, ' ');

describe('privacy nutrition label — storage table', () => {
  it('lists the marketplace-visibility preference with its key, literal value and source', () => {
    expect(normalized).toContain(
      "Marketplace-visibility preference | `AsyncStorage`, key `or.appVisibility.v1` (literal `'hidden'` when on) | `src/lib/storage/preferences.ts`"
    );
  });

  it('matches the preference as actually persisted', () => {
    const preferences = read('../lib/storage/preferences.ts');
    expect(preferences).toContain("export const APP_VISIBILITY_KEY = 'or.appVisibility.v1';");
    expect(preferences).toContain("AsyncStorage.setItem(APP_VISIBILITY_KEY, 'hidden')");
  });

  it('states what Disconnect leaves, what Settings resets, and what only the full wipe removes', () => {
    expect(normalized).toContain(
      'Disconnect leaves the theme preference, this marketplace-visibility preference and the public catalog/logo caches in place, and only the full wipe removes them'
    );
    expect(normalized).toContain(
      'Settings → Disconnect resets the marketplace-visibility preference to off'
    );
    expect(normalized).toContain('Delete all local data sweeps every `or.*` key');
    // The reset the label describes is the one Settings actually performs.
    const settings = read('../app/(tabs)/settings.tsx');
    expect(settings).toContain('setHiddenFromMarketplace(false)');
  });
});

describe('privacy nutrition label — nothing is logged', () => {
  it('describes no-console as error-grade, matching eslint.config.js', () => {
    expect(normalized).toContain(
      'sets `no-console` to error in app code (warn/error calls allowed; the rule is off only in scripts and tests)'
    );
    expect(normalized).not.toContain('sets `no-console` to warn');
    const eslint = read('../../eslint.config.js');
    expect(eslint).toContain("'no-console': ['error', { allow: ['warn', 'error'] }]");
    expect(eslint.split("'no-console': 'off'").length - 1).toBeGreaterThanOrEqual(2);
  });
});

describe('privacy nutrition label — image-proxy disclosures', () => {
  it('widens all three proxy sentences to provider-list icon URLs', () => {
    const widened =
      normalized.split("public https lab/provider icon URLs from OpenRouter's provider list")
        .length - 1;
    expect(widened).toBe(3);
    const rejected =
      normalized.split('literal-IP, localhost and private-network targets are rejected').length - 1;
    expect(rejected).toBe(3);
  });

  it('matches the logo fetching the app actually performs', () => {
    const vendorLogos = read('../lib/catalog/vendorLogos.ts');
    expect(vendorLogos).toContain('image-proxy?url=');
    expect(vendorLogos).toContain('t0.gstatic.com/faviconV2');
    expect(vendorLogos).toContain('isPublicHttpsUrl');
  });
});
