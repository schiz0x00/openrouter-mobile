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
 *     (so "always shows" a single destination string cannot creep back);
 *   - the external-link row enumerates every production file that imports
 *     from `lib/external.ts`, and `Linking.openURL(` appears in production
 *     `src/` only inside `lib/external.ts` itself — so a new external-link
 *     surface cannot silently drift out of the form's evidence (the row
 *     was twice rewritten incomplete: it named only `openExternalOrSay`
 *     sites and missed the hook-based and direct `openExternal` callers).
 *
 * Jest's Node environment provides `fs`/`__dirname`/`require`; the app
 * tsconfig restricts `types` to `jest`, so the two globals used are
 * declared narrowly here, following the sibling test.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

interface DirEntry {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
  readdirSync: (path: string, options: { withFileTypes: true }) => DirEntry[];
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

describe('play data safety — external-link evidence', () => {
  const srcRoot = `${__dirname}/..`;

  /** Every production `.ts`/`.tsx` under `src/` (tests excluded), absolute-ish paths. */
  function productionFiles(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        productionFiles(`${dir}/${entry.name}`, out);
      } else if (
        entry.isFile() &&
        /\.(ts|tsx)$/.test(entry.name) &&
        !entry.name.includes('.test.')
      ) {
        out.push(`${dir}/${entry.name}`);
      }
    }
    return out;
  }

  const files = productionFiles(srcRoot);
  const contentOf = (file: string): string => fs.readFileSync(file, 'utf8');
  /** `src/...` path as cited in the doc, for a file under `srcRoot`. */
  const docPathOf = (file: string): string => `src/${file.slice(srcRoot.length + 1)}`;

  it('confines Linking.openURL( to lib/external.ts in production code', () => {
    const offenders = files.filter(
      (file) =>
        docPathOf(file) !== 'src/lib/external.ts' && contentOf(file).includes('Linking.openURL(')
    );
    expect(offenders.map(docPathOf)).toEqual([]);
    expect(normalized).toContain('`Linking.openURL(...)` exists only in `src/lib/external.ts`');
  });

  it('enumerates every production importer of lib/external.ts, with its mechanism', () => {
    const importers = files.filter(
      (file) =>
        docPathOf(file) !== 'src/lib/external.ts' &&
        /from\s+['"][^'"]*lib\/external['"]/.test(contentOf(file))
    );
    // The enumeration is the point of the row: a new importer that is not
    // added to the doc fails here instead of drifting past the form.
    expect(importers.length).toBeGreaterThan(0);
    for (const file of importers) {
      expect(normalized).toContain(`\`${docPathOf(file)}\``);
    }
    // Each helper family actually in use is named (hook-based and direct
    // callers included, not only openExternalOrSay sites).
    expect(normalized).toContain('`openExternalOrSay`');
    expect(normalized).toContain('`useOpenExternal`');
    expect(normalized).toContain('`useSingleFlightExternalOpen`');
    expect(normalized).toContain('direct `openExternal` in `src/components/ui/States.tsx`');
    expect(normalized).toContain('`useSingleFlightExternalOpen` in `src/app/(tabs)/index.tsx`');
    expect(normalized).toContain('`src/components/ManagementGate.tsx`');
    // The destination invariant the row asserts.
    expect(normalized).toContain('Every destination is an `https://openrouter.ai/');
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
