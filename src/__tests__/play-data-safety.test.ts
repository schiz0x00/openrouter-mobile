/**
 * `app-store/play-data-safety.md` is the literal transcription source for
 * the Play Console Data safety form, so every citation and quoted string
 * in it has to stay true of the built app. These tests are the drift
 * alarm (mirroring `privacy-nutrition-label.test.ts`):
 *
 *   - the evidence pointers (bearer-token line in `attempt()`, the
 *     Keystore `setItemAsync`/`WHEN_UNLOCKED_THIS_DEVICE_ONLY` range, the
 *     credential-profile key, the theme-preference key) still name the
 *     lines actually holding each claim — expected line numbers are
 *     derived from the source files, never hard-coded;
 *   - the §4 prominent-disclosure quotes match the `connect.tsx`
 *     literals verbatim, including the web ephemeral-storage variant
 *     (so "always shows" a single destination string cannot creep back).
 *
 * Jest's Node environment provides `fs`/`__dirname`/`require`; the app
 * tsconfig restricts `types` to `jest`, so the two globals used are
 * declared narrowly here, following the sibling test.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');

const doc = read('../../app-store/play-data-safety.md');
/** The doc is hard-wrapped prose; phrase checks run on collapsed whitespace. */
const normalized = doc.replace(/\s+/g, ' ');

describe('play data safety — evidence pointers', () => {
  it('points the bearer-token claim at the attempt() line holding it', () => {
    const lines = read('../lib/api/client.ts').split('\n');
    const index = lines.findIndex((line) =>
      line.includes('headers.Authorization = `Bearer ${secret}`;')
    );
    expect(index).toBeGreaterThanOrEqual(0);
    expect(normalized).toContain('`src/lib/api/client.ts` line ' + (index + 1));
  });

  it('points the Keystore claim at the setItemAsync write and its accessibility option', () => {
    const lines = read('../lib/storage/vault.ts').split('\n');
    const lineOf = (needle: string): number => {
      const found = lines.findIndex((line) => line.includes(needle));
      expect(found).toBeGreaterThanOrEqual(0);
      return found + 1;
    };
    const writeLine = lineOf('store.setItemAsync(SECRET_KEY, secret, {');
    const accessibleEnd = lineOf(').WHEN_UNLOCKED_THIS_DEVICE_ONLY,');
    expect(normalized).toContain(`src/lib/storage/vault.ts:${writeLine}-${accessibleEnd}`);
  });

  it('points the credential-profile and theme keys at their declarations', () => {
    const vaultLines = read('../lib/storage/vault.ts').split('\n');
    const profileIndex = vaultLines.findIndex((line) =>
      line.includes("const PROFILE_KEY = 'or.credentialProfile.v1';")
    );
    expect(profileIndex).toBeGreaterThanOrEqual(0);
    expect(normalized).toContain(`src/lib/storage/vault.ts:${profileIndex + 1}`);

    const themeLines = read('../theme/ThemeProvider.tsx').split('\n');
    const themeIndex = themeLines.findIndex((line) =>
      line.includes("const THEME_STORAGE_KEY = 'or.theme.v1';")
    );
    expect(themeIndex).toBeGreaterThanOrEqual(0);
    expect(normalized).toContain(`src/theme/ThemeProvider.tsx:${themeIndex + 1}`);
  });

  it('qualifies clipboard deletion to copies this app registered', () => {
    expect(normalized).toContain('that this app registered');
    expect(normalized).not.toContain('any clipboard copy');
  });
});

describe('play data safety — prominent disclosure quotes', () => {
  const connect = read('../app/connect.tsx');

  it('quotes the native destination disclosure verbatim', () => {
    const literal =
      "const DESTINATION_DISCLOSURE = 'Only to openrouter.ai to verify; stored here.';";
    expect(connect).toContain(literal);
    expect(normalized).toContain('"Only to openrouter.ai to verify; stored here."');
  });

  it('quotes the web ephemeral destination variant verbatim', () => {
    const literal =
      "'Only to openrouter.ai to verify; stored only in memory for this browsing session — any script on this origin could read it.'";
    expect(connect).toContain(literal);
    expect(normalized).toContain(
      '"Only to openrouter.ai to verify; stored only in memory for this browsing session — any script on this origin could read it."'
    );
    expect(normalized).toContain('(`DESTINATION_DISCLOSURE_EPHEMERAL` in `connect.tsx`.)');
  });

  it('quotes the Management consequence verbatim, with "edit"', () => {
    const literal =
      "'A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it.'";
    expect(connect).toContain(literal);
    expect(normalized).toContain(
      '"A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it."'
    );
    expect(normalized).not.toContain('create and delete every key. Add');
    expect(normalized).not.toContain('The key is sent only to openrouter.ai to verify it');
  });
});
