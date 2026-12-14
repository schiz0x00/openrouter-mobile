/**
 * Play full-description formatting and honesty (fix-35):
 *
 *   - WHAT YOU GET rows put the label and its description on separate lines
 *     (`- Label` then an indented description). Play listings are plain text
 *     at phone width, so a `Label — description` row wrapped flush under the
 *     label and read as a new row; the label line is now its own anchor.
 *   - The DESIGNED TO BE HONEST section is one sentence per line instead of
 *     a single ~500-character paragraph with no break.
 *   - The spend-cap sentence qualifies expiry as create-only on *both* limbs:
 *     it exists only on key creation (the update route rejects `expires_at`),
 *     so the listing must not imply an existing key can be given an expiry —
 *     in the app or at openrouter.ai. The qualifier on the second limb
 *     ("when you create a regular key at openrouter.ai") is the fix-29
 *     residual of the in-app qualifier: "set both at openrouter.ai" read as
 *     expiry-on-an-existing-key.
 *   - The stated character count in the prose stays honest against the
 *     fence itself, within Play's 4,000 limit.
 *
 * Same narrow Node-global declarations as `app-store-review-notes.test.ts`.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const rawPlay = fs.readFileSync(`${__dirname}/../../app-store/play-store-listing.md`, 'utf8');
const listingBlock = rawPlay.split('## Full description')[1]!.split('```')[1]!.slice(1, -1);

describe('play-store listing — full description format (fix-35)', () => {
  it('stays within 4,000 characters and the stated count is honest', () => {
    expect(listingBlock.length).toBeLessThanOrEqual(4000);
    const stated = /verified: ([\d,]+) characters/.exec(rawPlay)?.[1]?.replace(/,/g, '');
    expect(stated).toBeTruthy();
    expect(Number(stated)).toBe(listingBlock.length);
    const spare = /character limit — (\d+) spare/.exec(rawPlay)?.[1];
    expect(spare).toBeTruthy();
    expect(Number(spare)).toBe(4000 - listingBlock.length);
    // The copy is plain ASCII (the WHAT YOU GET em dashes are gone), so the
    // character count Play applies is the count measured here.
    expect(/^[\x00-\x7F]*$/.test(listingBlock)).toBe(true);
  });

  it('puts each WHAT YOU GET label on its own line above its description', () => {
    const section = listingBlock
      .split('WHAT YOU GET\n')[1]!
      .split('\n\nWHAT THIS APP CANNOT DO')[0]!;
    const lines = section.split('\n');
    // Seven features, two lines each: `- Label`, then the indented text.
    expect(lines).toHaveLength(14);
    for (let i = 0; i < lines.length; i += 2) {
      expect(lines[i]).toMatch(/^- /);
      expect(lines[i]).not.toContain('—');
      expect(lines[i + 1]).toMatch(/^ {2}\S/);
      expect(lines[i + 1]).not.toMatch(/^- /);
    }
    expect(section).toContain('- Balance and credits\n  Credit balance and spend,');
    expect(section).toContain('- Request lookup\n  One request in full:');
    expect(section).not.toContain('Balance and credits —');
  });

  it('splits DESIGNED TO BE HONEST at sentence breaks, one sentence per line', () => {
    const section = listingBlock.split('DESIGNED TO BE HONEST\n')[1]!.split('\n\nPRIVACY')[0]!;
    const lines = section.split('\n');
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(line.endsWith('.')).toBe(true);
      // No second sentence hiding mid-line behind a wrap.
      expect(line).not.toContain('. ');
    }
    expect(lines[0]).toBe('A regular key cannot see your balance.');
  });

  it('qualifies expiry as create-only in the spend-cap sentence', () => {
    expect(listingBlock).toContain(
      'Set a spend cap in the app with a Management key - and an expiry when you create the key - ' +
        'or set both when you create a regular key at openrouter.ai.'
    );
    expect(listingBlock).not.toContain(
      'Set a spend cap and expiry with a Management key in the app,'
    );
    // The unqualified second limb must not come back: "set both at
    // openrouter.ai" implies an expiry can be set on an existing regular
    // key, which the update route and create-only expiry both refuse.
    expect(listingBlock).not.toContain('or set both at openrouter.ai for a regular key.');
  });

  it('does not claim the Android key is readable only while unlocked (fix-29)', () => {
    // `keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY` is iOS-only in
    // expo-secure-store and is silently dropped on Android, where the entry
    // lives in EncryptedSharedPreferences readable by the app process after
    // first unlock. This is an Android listing, so the unlocked-only clause
    // (and the `requireAuthentication` behaviour it implied, which the app
    // deliberately does not use) must not be promised here. The neighbouring
    // claims — Keystore storage, encryption, backup exclusion — are real.
    expect(listingBlock).not.toContain('readable only while unlocked');
    expect(listingBlock).toContain(
      'It is stored in the Android Keystore, encrypted and excluded from backup.'
    );
  });
});
