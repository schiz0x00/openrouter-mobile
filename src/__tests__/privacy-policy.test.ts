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
 *     and marketplace-visibility preferences really are stored on web;
 *   - the §4 catalog row (and the §6 stays-behind clause), whose
 *     on-disk/instant-next-launch claim is native-only for the same reason:
 *     `queryCache.ts` persists nothing on web (`documentDirectory` is
 *     `null` there), so the web build holds the public catalog and
 *     provider logos in memory for the browsing session only, matching
 *     `lib/legal.ts`'s ephemeral summary.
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

describe('hosted privacy policy — §2 store-declaration split', () => {
  const section2Start = policy.indexOf('## 2.');
  const section3Start = policy.indexOf('## 3.', section2Start);
  const section2 = policy.slice(section2Start, section3Start);

  it('attributes each data type to the instrument that actually declares it', () => {
    expect(section2Start).toBeGreaterThanOrEqual(0);
    expect(section3Start).toBeGreaterThan(section2Start);
    // Play Data Safety declares User IDs only (Play has no Credentials category).
    expect(section2).toContain(
      'Google Play Data Safety** declares **one** type: **Personal info → User IDs**'
    );
    // The Apple App Privacy label declares User ID only.
    expect(section2).toContain(
      "Apple's App Privacy label** (App Store Connect) currently declares **one** type: **Identifiers → User ID**"
    );
    // Only the shipped PrivacyInfo.xcprivacy declares two types.
    expect(section2).toContain(
      'Only the shipped Apple privacy manifest** (`PrivacyInfo.xcprivacy` in the binary) declares **two** types: **Credentials** (the API key itself) and **Identifiers → User ID**'
    );
    // The pending label/manifest election is recorded, not smoothed over.
    expect(section2).toContain(
      'the pending election — declare Credentials in the label as well, or narrow the manifest to User ID only, at the next App Store Connect filing — is documented in `privacy-nutrition-label.md`'
    );
    // The old sentence misattributed the two-type declaration to both the
    // store listing and the manifest; it must not come back.
    expect(section2).not.toContain("the app's store listing and its Apple privacy");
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
    // The profile write is `persistProfile` (plus `saveCredential`'s direct
    // slot write): both delegate to `profileWriteUnderlying`, which yields
    // no op on web, so neither write ever lands there. `persistProfile`
    // awaits the op only when one exists (`if (underlying)`).
    const persistStart = vault.indexOf('export function persistProfile');
    expect(persistStart).toBeGreaterThanOrEqual(0);
    const persistBody = vault.slice(persistStart, vault.indexOf('\n}\n', persistStart));
    expect(persistBody).toContain('profileWriteUnderlying(clean)');
    expect(persistBody).toContain('if (underlying)');
    // The web refusal itself lives in the underlying-op helper the writes
    // delegate to: on web it yields no op, so the writes above are no-ops.
    const underlyingStart = vault.indexOf('function profileWriteUnderlying');
    expect(underlyingStart).toBeGreaterThanOrEqual(0);
    const underlyingBody = vault.slice(underlyingStart, vault.indexOf('\n}\n', underlyingStart));
    expect(underlyingBody).toContain('if (isWeb) return undefined;');
  });
});

describe('hosted privacy policy — §4 catalog row web qualification', () => {
  it('qualifies catalog persistence as native-only, web memory-only', () => {
    // The catalog table row: kept on disk so the next launch is instant —
    // native only, with the web session-memory carve-out mirroring the
    // profile row above it.
    expect(section4).toContain(
      'Native builds only: the web build holds the public catalog and provider logos in memory for the browsing session and never persists them to disk.'
    );
    // The paragraph after the table must carry the same scope, not a bare
    // "persisted to disk" the web build cannot honour.
    expect(section4).toContain(
      'Only the credential-free public catalog and provider icons above are persisted to disk, and only on native builds: on the web they are held in memory for the browsing session (see below).'
    );
    // And the web paragraph itself must carve the catalog out alongside
    // the key/profile/hash, in `lib/legal.ts`'s ephemeral wording.
    expect(section4).toContain(
      'The public model catalog and provider logos are kept in memory only on the web — for the browsing session — and are never persisted to disk.'
    );
  });

  it('matches queryCache persisting nothing on web', () => {
    const queryCache = read('../lib/storage/queryCache.ts');
    // `documentDirectory` is null on web, so every bucket URI is null…
    expect(queryCache).toContain(
      '`documentDirectory` is `null` on web, where nothing is persisted'
    );
    // …and the persister refuses to subscribe at all there.
    expect(queryCache).toContain("if (!bucketUri('models')) return () => {};");
  });

  it('scopes the §6 stays-behind catalog files to native builds', () => {
    const section6Start = policy.indexOf('## 6.');
    const section7Start = policy.indexOf('## 7.', section6Start);
    expect(section6Start).toBeGreaterThanOrEqual(0);
    expect(section7Start).toBeGreaterThan(section6Start);
    const section6 = policy.slice(section6Start, section7Start);
    expect(section6).toContain(
      'On native builds, the credential-free public catalog files and lab-logo image cache (see section 4): public model/provider data and logos only, kept so the catalog opens instantly'
    );
    expect(section6).toContain(
      'The web build holds the catalog and logos in memory for the browsing session instead, so none of it is persisted there to stay behind.'
    );
  });
});

describe('hosted privacy policy — §3 attribution-header scope', () => {
  const section3Start = policy.indexOf('## 3.');
  const section4StartWithin3 = policy.indexOf('## 4.', section3Start);
  const section3 = policy.slice(section3Start, section4StartWithin3);

  it('sends the attribution headers on every client API request, not account requests only', () => {
    expect(section3Start).toBeGreaterThanOrEqual(0);
    expect(section4StartWithin3).toBeGreaterThan(section3Start);
    expect(section3).toContain(
      'Sent on every client API request — account, public catalog, provider lists and the connect check; logo image loads themselves send neither header.'
    );
    // The old account-only scope must not come back.
    expect(section3).not.toContain('Alongside the key on account requests');
  });
});

describe('hosted privacy policy — §4 cross-tab coordination keys', () => {
  it('discloses both keys, as non-secret nonce/timestamp markers, in the table and the web paragraph', () => {
    const count = (needle: string): number => section4.split(needle).length - 1;
    // At least twice each: once in the §4 storage table, once in the
    // web-storage paragraph that follows it.
    expect(count('`or.credentialCleared.v1`')).toBeGreaterThanOrEqual(2);
    expect(count('`or.credentialWipe.v1`')).toBeGreaterThanOrEqual(2);
    expect(section4).toContain(
      'coordination markers, not credential-derived and not secret: `or.credentialCleared.v1` holds a random nonce and a timestamp, and `or.credentialWipe.v1` holds an epoch-millisecond timestamp'
    );
    expect(section4).toContain(
      'Neither value contains the key, your account id, or any other account data.'
    );
  });

  it('matches the coordination keys the app actually writes on web', () => {
    const vault = read('../lib/storage/vault.ts');
    expect(vault).toContain("const CROSS_TAB_TOMBSTONE_KEY = 'or.credentialCleared.v1';");
    const crossTabWipe = read('../app/crossTabWipe.ts');
    expect(crossTabWipe).toContain(
      "export const CROSS_TAB_WIPE_STORAGE_KEY = 'or.credentialWipe.v1';"
    );
  });
});
