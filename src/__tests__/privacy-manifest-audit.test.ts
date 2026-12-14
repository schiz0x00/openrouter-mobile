/**
 * Drift guard for the audit header in `assets/PrivacyInfo.xcprivacy`.
 *
 * The header records an audit that "scanned every package in the hoisted
 * node_modules" and lists, per required-reason category, the package and
 * call site behind each declared reason. That list is evidence inside a
 * legal declaration, so a row citing a package that is not in the tree is
 * phantom evidence: `expo-device ios/DeviceModule.swift -systemUptime`
 * was listed for SystemBootTime while `expo-device` was absent from
 * `package.json`, `pnpm-lock.yaml` and `node_modules` alike (the
 * category itself remains covered by react-native's `mach_absolute_time`
 * sites, which is why this guard checks the audit rows, not the
 * declarations). This suite extracts the package tokens leading each
 * audit row and asserts every one exists in the lockfile, so the header
 * cannot silently cite a package the tree does not ship again.
 *
 * Same narrow Node-global declarations as the sibling docs suites
 * (`app-store-review-notes.test.ts`): the app tsconfig restricts `types`
 * to `jest`.
 */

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

    // The audit "Results:" list only: from there to the REASONS heading.
    // (Package rows lead their lines; prose continuations, category
    // headings and shipped-reason annotations do not match the row shape
    // below, and the hyphen/scope filter rejects the word-shaped tokens
    // that do.)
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
    // Removing the phantom expo-device row must not drop the category:
    // react-native's frame-timing primitives call `mach_absolute_time`
    // in the shipped binary, which 35F9.1 covers.
    expect(manifest).toContain('<string>NSPrivacyAccessedAPICategorySystemBootTime</string>');
    expect(manifest).toContain('<string>35F9.1</string>');
    expect(manifest).not.toContain('expo-device');
  });
});
