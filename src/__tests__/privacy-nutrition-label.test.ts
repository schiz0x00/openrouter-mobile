/**
 * Pins `app-store/privacy-nutrition-label.md` claims to the code they
 * describe, so label and app cannot drift apart. Runs in Jest's Node env;
 * the two globals used are declared narrowly (app tsconfig has no Node types).
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');

const label = read('../../app-store/privacy-nutrition-label.md');
/** Label is hard-wrapped; phrase checks run on collapsed whitespace. */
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
      'Disconnect leaves the theme preference and the public catalog/logo caches in place, and resets the marketplace-visibility preference to off'
    );
    expect(normalized).not.toContain(
      'Disconnect leaves the theme preference, this marketplace-visibility preference'
    );
    expect(normalized).not.toContain('only the full wipe removes them');
    expect(normalized).toContain('Delete all local data sweeps every `or.*` key');
    // Scope to onDisconnect's body: the same reset call also appears in the full wipe.
    const settings = read('../app/(tabs)/settings.tsx');
    const onDisconnectStart = settings.indexOf('const onDisconnect');
    const onDisconnectEnd = settings.indexOf('const onDeleteAll', onDisconnectStart);
    expect(onDisconnectStart).toBeGreaterThanOrEqual(0);
    expect(onDisconnectEnd).toBeGreaterThan(onDisconnectStart);
    const onDisconnectBody = settings.slice(onDisconnectStart, onDisconnectEnd);
    expect(onDisconnectBody).toContain('const ok = await disconnect();');
    expect(onDisconnectBody).toContain('if (!ok)');
    expect(onDisconnectBody).toContain("setHiddenFromMarketplace(false, { origin: 'reset' })");
    // `false` removes the key, not a stored 'visible' literal.
    const preferences = read('../lib/storage/preferences.ts');
    expect(preferences).toContain('AsyncStorage.removeItem(APP_VISIBILITY_KEY)');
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
      normalized.split(
        'literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host targets are rejected'
      ).length - 1;
    expect(rejected).toBe(3);
  });

  it('matches the logo fetching the app actually performs', () => {
    const vendorLogos = read('../lib/catalog/vendorLogos.ts');
    expect(vendorLogos).toContain('image-proxy?url=');
    expect(vendorLogos).toContain('t0.gstatic.com/faviconV2');
    expect(vendorLogos).toContain('isPublicHttpsUrl');
  });
});

describe('privacy nutrition label — transmission evidence pointers', () => {
  it('points the bearer-token and visibility-header claims at the attempt() code holding them', () => {
    // Expected lines derived from client.ts itself, never hard-coded.
    const lines = read('../lib/api/client.ts').split('\n');
    const lineOf = (needle: string): number => {
      const index = lines.findIndex((line) => line.includes(needle));
      expect(index).toBeGreaterThanOrEqual(0);
      return index + 1;
    };
    const bearerLine = lineOf('headers.Authorization = `Bearer ${secret}`;');
    const visibilityLine = lineOf(
      "if (appHiddenFromMarketplace) headers['X-OpenRouter-App-Visibility'] = 'hidden';"
    );
    const attributionStart = lineOf('export const ATTRIBUTION_HEADERS');
    const attributionEnd = lineOf("'X-OpenRouter-Title': 'OpenRouter Mobile',") + 1;

    expect(normalized).toContain('`attempt()` in `src/lib/api/client.ts` line ' + bearerLine);
    expect(normalized).toContain('`attempt()` in `src/lib/api/client.ts` line ' + visibilityLine);
    expect(normalized).toContain(
      '`ATTRIBUTION_HEADERS` in `src/lib/api/client.ts` lines ' +
        attributionStart +
        '-' +
        attributionEnd
    );
    expect(normalized).not.toContain('src/lib/api/client.ts:519');
    expect(normalized).not.toContain('src/lib/api/client.ts:421');
  });
});
