/**
 * Play full-description formatting and honesty:
 *   - WHAT YOU GET: label and description on separate lines.
 *   - DESIGNED TO BE HONEST: one sentence per line.
 *   - The spend-cap sentence qualifies expiry as create-only on both
 *     limbs (expiry exists only on key creation, in app or at openrouter.ai).
 *   - The stated character count stays honest within Play's 4,000 limit.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const rawPlay = fs.readFileSync(`${__dirname}/../../app-store/play-store-listing.md`, 'utf8');
const listingBlock = rawPlay.split('## Full description')[1]!.split('```')[1]!.slice(1, -1);

describe('play-store listing — full description format', () => {
  it('stays within 4,000 characters and the stated count is honest', () => {
    expect(listingBlock.length).toBeLessThanOrEqual(4000);
    const stated = /verified: ([\d,]+) characters/.exec(rawPlay)?.[1]?.replace(/,/g, '');
    expect(stated).toBeTruthy();
    expect(Number(stated)).toBe(listingBlock.length);
    const spare = /character limit — (\d+) spare/.exec(rawPlay)?.[1];
    expect(spare).toBeTruthy();
    expect(Number(spare)).toBe(4000 - listingBlock.length);
    // Plain ASCII, so the count Play applies is the count measured here.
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
    // The unqualified second limb implies expiry on an existing key.
    expect(listingBlock).not.toContain('or set both at openrouter.ai for a regular key.');
  });

  it('does not claim the Android key is readable only while unlocked', () => {
    // `keychainAccessible` is iOS-only and silently dropped on Android, so
    // an unlocked-only promise would be false here; the Keystore/encryption
    // claims beside it are real.
    expect(listingBlock).not.toContain('readable only while unlocked');
    expect(listingBlock).toContain(
      'It is stored in the Android Keystore, encrypted and excluded from backup.'
    );
  });
});
