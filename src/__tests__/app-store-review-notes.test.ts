/**
 * `app-store/app-store-review-notes.md` is pasted into App Store Connect, so
 * its factual claims have to stay true of the built app. These tests are the
 * drift alarm for the claims most recently corrected:
 *
 *   - the attribution headers really are `ATTRIBUTION_HEADERS` in
 *     `src/lib/api/client.ts` (at whatever lines they occupy today —
 *     derived below, never hard-coded), and the connect/verify probe
 *     (`probeKey` in `src/state/credential.ts`) really does send them (with
 *     the conditional visibility header) — so the review notes, the Play
 *     listing accuracy table and the nutrition label must not claim the
 *     probe sends none, matching `privacy-policy.md` §3;
 *   - Settings → Disconnect really does reset the marketplace-visibility
 *     preference to off (it does not survive), leaving only the theme
 *     preference and the public caches — in both §4 and the §8 copy-paste
 *     block;
 *   - the iOS Keychain-reinstall-survival sentence really lives in the
 *     Security section ('Uninstalling is not a revoke' + 'The full security
 *     picture' disclosure), not in either removal control — §4 and §8 cite
 *     it there;
 *   - the shipped `assets/PrivacyInfo.xcprivacy` really does declare two
 *     collected data types (Credentials and User ID, linked, not tracking,
 *     App Functionality), making the manifest the more inclusive statement
 *     than the one-type App Privacy label, with the 2026-12-14 decision
 *     recorded in `privacy-nutrition-label.md`.
 *
 * Same Node-environment note as `privacy-nutrition-label.test.ts`: the app
 * tsconfig restricts `types` to `jest`, so the two Node globals used here
 * are declared with the narrow shapes the assertions need.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');
/**
 * The docs are hard-wrapped prose; phrase checks run on collapsed whitespace.
 * Blockquote markers (§8 is a copy-paste blockquote) are stripped first, or a
 * phrase spanning two `>` lines would never match.
 */
const collapsed = (relative: string): string =>
  read(relative).replace(/^> ?/gm, '').replace(/\s+/g, ' ');

const notes = collapsed('../../app-store/app-store-review-notes.md');
const playListing = collapsed('../../app-store/play-store-listing.md');
const nutritionLabel = collapsed('../../app-store/privacy-nutrition-label.md');

describe('app-store review notes — attribution headers and the probe', () => {
  it('cites ATTRIBUTION_HEADERS symbol-first at its real definition', () => {
    // Derive the line numbers from client.ts itself (the sibling
    // nutrition-label/Data Safety tests' `lineOf` pattern): a hard-coded
    // "lines 62-65" stayed green when a comment above the constant moved
    // it, leaving both documents citing dead lines. The closing line is
    // the `});` after the last header entry.
    const clientLines = read('../lib/api/client.ts').split('\n');
    const lineOf = (needle: string): number => {
      const found = clientLines.findIndex((line) => line.includes(needle));
      expect(found).toBeGreaterThanOrEqual(0);
      return found + 1;
    };
    const attributionStart = lineOf('export const ATTRIBUTION_HEADERS');
    const attributionEnd = lineOf("'X-OpenRouter-Title': 'OpenRouter Mobile',") + 1;
    const baseUrlLine = lineOf('export const API_BASE_URL');
    expect(notes).toContain(
      '`X-OpenRouter-Title` — `ATTRIBUTION_HEADERS` in `src/lib/api/client.ts` lines ' +
        attributionStart +
        '-' +
        attributionEnd
    );
    // The Play listing's accuracy table cites the same two definitions.
    expect(playListing).toContain(
      '`ATTRIBUTION_HEADERS` in `src/lib/api/client.ts` (lines ' +
        attributionStart +
        '-' +
        attributionEnd +
        ')'
    );
    expect(playListing).toContain(
      '`API_BASE_URL` in `src/lib/api/client.ts` (line ' + baseUrlLine + ')'
    );
    expect(notes).not.toContain('src/lib/api/client.ts:61-64');
    const client = read('../lib/api/client.ts');
    expect(client).toContain('export const ATTRIBUTION_HEADERS');
    expect(client).toContain("'HTTP-Referer': 'https://openrouter.ai/settings/keys'");
    expect(client).toContain("'X-OpenRouter-Title': 'OpenRouter Mobile'");
  });

  it('says the headers are sent on the connect check too, in all three documents', () => {
    for (const doc of [notes, playListing, nutritionLabel]) {
      expect(doc).toContain(
        'Sent on every client API request — account, public catalog, provider lists and the connect check. Logo image loads themselves send neither header'
      );
      expect(doc).not.toContain('sends no attribution headers');
      expect(doc).not.toContain('send no attribution headers');
    }
    // The probe really does send them: probeKey spreads ATTRIBUTION_HEADERS
    // and adds the conditional visibility header, exactly as privacy-policy §3 says.
    const credential = read('../state/credential.ts');
    const probeStart = credential.indexOf('async function probeKey(secret');
    expect(probeStart).toBeGreaterThanOrEqual(0);
    const fetchAt = credential.indexOf("fetch('https://openrouter.ai/api/v1/key'", probeStart);
    expect(fetchAt).toBeGreaterThan(probeStart);
    const probeBody = credential.slice(probeStart, fetchAt + 900);
    expect(probeBody).toContain('...ATTRIBUTION_HEADERS');
    expect(probeBody).toContain("'X-OpenRouter-App-Visibility': 'hidden'");
  });
});

describe('app-store review notes — what Disconnect leaves behind', () => {
  it('§4: only theme and public caches survive; visibility is reset to off', () => {
    expect(notes).toContain(
      'What survives a Disconnect is the light/dark/system theme preference and the credential-free public caches'
    );
    expect(notes).toContain(
      'Disconnect also resets the marketplace-visibility preference (`or.appVisibility.v1`) to off, so a hidden choice under one account is not inherited by the next'
    );
    expect(notes).not.toContain('the theme and visibility preferences are not linked');
    // The full wipe still resets both preferences.
    expect(notes).toContain(
      'The full wipe removes all of them: it resets the theme **and** visibility preferences'
    );
  });

  it('§8 copy-paste block matches §4', () => {
    expect(notes).toContain(
      'and resets the marketplace-visibility preference (`or.appVisibility.v1`) to off, but leaves the theme preference and the public catalog/logo caches in place'
    );
    expect(notes).not.toContain(
      'leaves the theme preference, the marketplace-visibility preference'
    );
  });
});

describe('app-store review notes — iOS reinstall survival lives in Security', () => {
  it('§4 and §8 cite the Security section, not either removal control', () => {
    // Neither the Disconnect nor the Delete-all section/sheet carries the
    // reinstall sentence — it exists only in the Security section's
    // 'Uninstalling is not a revoke' fact and 'The full security picture'
    // disclosure, so the notes must point a reviewer there explicitly
    // rather than claiming both removal controls state it.
    expect(notes).not.toContain('app states in both sections that the Keychain survives reinstall');
    expect(notes).toContain(
      "Security section — the 'Uninstalling is not a revoke' fact says deleting the app doesn't reliably remove the key"
    );
    expect(notes).toContain(
      "'The full security picture' disclosure adds that the Keychain survives reinstalling under the same bundle id"
    );
    expect(notes).toContain(
      'Neither control mentions iOS reinstall survival — that point is in Settings > Security'
    );
    expect(notes).toContain(
      'where the "Uninstalling is not a revoke" fact and "The full security picture" disclosure note that on iOS the Keychain survives reinstall under the same bundle id'
    );
    // And Settings really renders both statements the notes cite.
    const settings = read('../app/(tabs)/settings.tsx');
    expect(settings).toContain('title="Uninstalling is not a revoke"');
    expect(settings).toContain('title="The full security picture"');
    expect(settings).toContain(
      'On iOS the Keychain survives reinstalling this app under the same bundle id'
    );
  });
});

describe('app-store review notes — privacy manifest vs App Privacy label', () => {
  it('§5: the manifest declares two types and is the more inclusive statement', () => {
    expect(notes).toContain('declares **two** collected data types');
    expect(notes).toContain('Credentials (the API key) and User ID (the account id)');
    expect(notes).toContain(
      'while the App Privacy label declares **one** (Identifiers → User ID), so the manifest is the *more* inclusive of the two statements, not the less'
    );
    expect(notes).not.toContain('`NSPrivacyCollectedDataTypes` is empty');
    expect(notes).not.toContain('more conservative of the two statements');
  });

  it('matches the shipped PrivacyInfo.xcprivacy', () => {
    const plist = read('../../assets/PrivacyInfo.xcprivacy');
    expect(plist).toContain('NSPrivacyCollectedDataTypeCredentials');
    expect(plist).toContain('NSPrivacyCollectedDataTypeUserID');
    expect(plist).toContain('NSPrivacyCollectedDataTypePurposeAppFunctionality');
    expect(plist).toContain('<key>NSPrivacyTracking</key>');
  });

  it('cross-references the 2026-12-14 decision in the nutrition label', () => {
    expect(notes).toContain(
      'Decision recorded 2026-12-14 in `privacy-nutrition-label.md`: the shipped manifest stays as it is'
    );
    expect(notes).toContain('in one change set across all four declarations');
    expect(nutritionLabel).toContain(
      'Decision recorded (2026-12-14): the shipped manifest is the source of truth and its two declarations stay'
    );
  });
});

describe('app-store review notes — generation lookup wording', () => {
  it('§8 spells out "generation id" with no stray-space typo', () => {
    expect(notes).toContain('plus a lookup for a single request by its generation id');
    expect(notes).not.toContain('gen- id');
  });
});

describe('play-store listing — verbatim full description', () => {
  const rawPlay = read('../../app-store/play-store-listing.md');
  const listingBlock = rawPlay.split('## Full description')[1]!.split('```')[1]!.slice(1, -1);

  it('is unwrapped to one line per paragraph/bullet and its stated count is honest', () => {
    expect(listingBlock.length).toBe(3710);
    expect(rawPlay).toContain('3,710 characters');
    expect(rawPlay).toContain('290 spare');
    expect(listingBlock).toContain(
      "lab logos load via openrouter.ai's image proxy (Google favicons and provider icons)"
    );
    expect(listingBlock).toContain(
      'Not affiliated with, endorsed by, or supported by OpenRouter. Your account'
    );
    expect(listingBlock).not.toContain('Not affiliated with,\n');
  });

  it('contains no "gen- id" and does not claim the title disclaims affiliation', () => {
    expect(rawPlay).not.toContain('gen- id');
    expect(listingBlock.match(/generation id/g)).toHaveLength(2);
    expect(playListing).not.toContain('disclaims affiliation in the title');
    expect(playListing).toContain('The recommended title itself carries no such disclaimer');
  });

  it('review notes §8 contains no "gen- id"', () => {
    expect(notes).not.toContain('gen- id');
    expect(notes).toContain('by its generation id');
  });
});

describe('play-store listing — app name and short description counts', () => {
  const rawPlay = read('../../app-store/play-store-listing.md');

  /** Fenced blocks between two `##` headings, unwrapped as transcribed. */
  const fencesIn = (section: string): string[] =>
    section
      .split('```')
      .filter((_, i) => i % 2 === 1)
      .map((block) => block.slice(1, -1));

  const appNameSection = rawPlay.split('## App name')[1]!.split('## Short description')[0]!;
  const appNames = fencesIn(appNameSection);
  const shortSection = rawPlay.split('## Short description')[1]!.split('## Full description')[0]!;
  const shortDescriptions = fencesIn(shortSection);

  it('pins both App name fences at their stated counts (Play limit 30)', () => {
    // Extracted from the fences themselves, not the prose claims: an edit
    // past 30 was previously only rejected at Play Console transcription.
    expect(appNames).toHaveLength(2);
    const [recommended, fallback] = appNames;
    expect(recommended).toBe('OpenRouter: AI Spend & Keys');
    expect(recommended!.length).toBe(27);
    expect(recommended!.length).toBeLessThanOrEqual(30);
    expect(fallback).toBe('OpenRouter Companion');
    expect(fallback!.length).toBe(20);
    expect(fallback!.length).toBeLessThanOrEqual(30);
    expect(rawPlay).toContain('27 / 30');
    expect(rawPlay).toContain('20 / 30');
  });

  it('pins the Short description fence at its stated count (Play limit 80)', () => {
    expect(shortDescriptions.length).toBeGreaterThanOrEqual(1);
    const [short] = shortDescriptions;
    expect(short).toBe(
      'Unofficial client for your OpenRouter balance, spend, models and API keys.'
    );
    expect(short!.length).toBe(74);
    expect(short!.length).toBeLessThanOrEqual(80);
    expect(rawPlay).toContain('74 / 80');
  });
});
