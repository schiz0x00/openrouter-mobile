/**
 * `app-store/privacy-policy.md` §4 makes two storage claims that are easy
 * to lose in a tidy-up and false without their qualifiers:
 *
 *   - the web paragraph's one credential-derived exception: a one-way
 *     SHA-256 hash of a copied key (never the key itself) in
 *     `sessionStorage`, kept solely so the clipboard copy can be cleared
 *     after a reload past its 60-second deadline, and deleted when the
 *     copy is cleared or all local data is deleted
 *     (`src/lib/storage/clipboardSecret.ts` really persists that comparator
 *     with a 60_000ms deadline);
 *   - the §4 table row for the redacted label/type/account-id profile,
 *     whose unqualified `AsyncStorage` claim is native-only: the web vault
 *     refuses to write the profile (`writeProfileToStorage` returns early
 *     on web) and holds it in memory for the browsing session, while theme
 *     and marketplace-visibility preferences really are stored on web.
 *
 * These pins keep the hosted policy in step with `lib/legal.ts`'s
 * `DATA_SUMMARY` (whose header requires the two to agree) and with the code
 * that makes each claim true. This test runs in Jest's Node environment —
 * see `privacy-nutrition-label.test.ts` for why `fs`/`__dirname`/`require`
 * are declared locally instead of pulling `@types/node` into the app
 * typecheck.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');

/** The hosted policy is hard-wrapped prose; phrase checks run collapsed. */
const policy = read('../../app-store/privacy-policy.md').replace(/\s+/g, ' ');

const section4Start = policy.indexOf('## 4.');
const section5Start = policy.indexOf('## 5.', section4Start);
const section4 = policy.slice(section4Start, section5Start);

describe('hosted privacy policy — §4 web clipboard-hash disclosure', () => {
  it('discloses the one credential-derived web write: the SHA-256 sessionStorage comparator', () => {
    expect(section4Start).toBeGreaterThanOrEqual(0);
    expect(section5Start).toBeGreaterThan(section4Start);
    expect(section4).toContain(
      'The one credential-derived item ever written in the web build is not the key: when you copy your key, the app stores a one-way SHA-256 hash of it (never the key itself) in sessionStorage, solely so the clipboard copy can still be cleared after a page reload once its 60-second deadline passes.'
    );
    expect(section4).toContain(
      'The hash is deleted when the clipboard copy is cleared and when you delete all local data.'
    );
    // The memory-only claim it qualifies stays in the same paragraph.
    expect(section4).toContain(
      'holds it in memory for that browsing session only. It does not fall back to `localStorage`'
    );
  });

  it('matches the comparator the app actually persists', () => {
    const clipboardSecret = read('../lib/storage/clipboardSecret.ts');
    expect(clipboardSecret).toContain('export const CLIPBOARD_SECRET_CLEAR_MS = 60_000;');
    expect(clipboardSecret).toContain(".digest('SHA-256'");
    expect(clipboardSecret).toContain('sessionStorage');
    expect(clipboardSecret).toContain('export function deleteStoredClipboardComparator');
  });
});

describe('hosted privacy policy — §4 profile row web qualification', () => {
  it('qualifies the AsyncStorage profile claim as native-only, preferences excepted', () => {
    expect(section4).toContain(
      'Native builds only: the web build holds this profile in memory for the browsing session and never writes it to storage (theme and marketplace-visibility preferences are stored on web).'
    );
  });

  it('matches the vault refusing to write the profile on web', () => {
    const vault = read('../lib/storage/vault.ts');
    const writeStart = vault.indexOf('async function writeProfileToStorage');
    expect(writeStart).toBeGreaterThanOrEqual(0);
    const writeBody = vault.slice(writeStart, vault.indexOf('\n}\n', writeStart));
    expect(writeBody).toContain('if (isWeb) return;');
  });
});
