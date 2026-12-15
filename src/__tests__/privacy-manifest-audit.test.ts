/**
 * Drift guard for the audit header in `assets/PrivacyInfo.xcprivacy`: every
 * package it cites must exist in the lockfile. A row citing an absent package
 * is phantom evidence inside a legal declaration (the category itself stays
 * covered by other call sites, which is why this checks rows, not
 * declarations).
 */

// Same narrow Node-global declarations as the sibling docs suites: the app
// tsconfig restricts `types` to `jest`.
declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');

describe('privacy manifest audit header', () => {
  it('names only packages present in the lockfile', () => {
    const manifest = read('../../assets/PrivacyInfo.xcprivacy');
    const lockfile = read('../../pnpm-lock.yaml');

    const results = manifest.split('Results:')[1]?.split('REASONS ARE')[0] ?? '';
    expect(results).toContain('NSPrivacyAccessedAPICategorySystemBootTime');

    const packages = new Set<string>();
    for (const line of results.split('\n')) {
      const token = line.match(/^\s+(@[\w.-]+\/[\w.-]+|[\w][\w.-]*)\s{2,}/)?.[1];
      if (token && /[-/]/.test(token)) packages.add(token);
    }

    // Non-vacuous: the rows this guard exists for were actually extracted.
    expect([...packages]).toEqual(
      expect.arrayContaining([
        'react-native',
        'expo-file-system',
        'expo-constants',
        'expo-system-ui',
        '@react-native-async-storage/async-storage',
      ])
    );

    for (const pkg of packages) {
      expect(lockfile).toContain(`${pkg}@`);
    }
  });

  it('still declares SystemBootTime on the react-native call sites', () => {
    const manifest = read('../../assets/PrivacyInfo.xcprivacy');
    expect(manifest).toContain('<string>NSPrivacyAccessedAPICategorySystemBootTime</string>');
    expect(manifest).toContain('<string>35F9.1</string>');
    expect(manifest).not.toContain('expo-device');
  });
});
