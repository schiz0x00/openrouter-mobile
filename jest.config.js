/** @type {import('jest').Config} */
module.exports = {
  preset: 'jest-expo',
  // Cap parallelism: the default (cores - 1 = 23 workers here) exhausted RAM+swap
  // and got earlyoom killing unrelated processes. Override per run with -w if needed.
  maxWorkers: '25%',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@/assets/(.*)$': '<rootDir>/assets/$1',
  },
  // `transformIgnorePatterns` is deliberately **not** set here.
  //
  // A hand-written copy of the pattern used to live at this key. It read like
  // the preset's, but it was missing the `.pnpm` arm, so it did not mean what it
  // looked like: for this repo (pnpm, so packages are reached through a
  // symlinked path *and* a `node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>`
  // realpath) the copy ignored every realpath, while the preset transforms them.
  // Verified by testing both patterns against real paths: the copy marked
  // `.pnpm/react-native-svg@…/src/index.ts` IGNORED and the preset marked it
  // transformed. Nothing failed on that today only because the packages used
  // here happen to be reached through their symlinks; the next dependency whose
  // dist needs compiling would have failed with a syntax error inside a
  // package, which reads as "jest is broken" rather than "this config is wrong".
  //
  // The preset's pattern also carries two exclusions the copy had dropped —
  // `node_modules/react-native-reanimated/plugin/` (which otherwise trips
  // "Reentrant plugin detected") and `node_modules/@react-native/babel-preset/`
  // (part of the transformer itself) — so inheriting it is strictly better than
  // maintaining a near-copy.
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    '!src/**/*.d.ts',
    '!src/**/index.ts',
    '!src/testing/**',
  ],
  // Coverage ratchet (gauntlet round 3): measured baseline at introduction was
  // 86.6 statements / 76.9 branches / 83.5 functions / 89.3 lines, and a
  // re-measurement before wiring enforcement into `validate`
  // (`jest --coverage`, full suite) still read 86.57 / 76.95 / 83.51 / 89.27,
  // so the thresholds below are unchanged — they still sit ~4 points below
  // baseline, enough that a small uncovered addition does not break the run,
  // but silent erosion (deleting tests, landing untested branches) trips
  // them.
  //
  // These thresholds are only checked when Jest runs with `--coverage`, so
  // enforcement lives in the `test:coverage` script, which `validate` runs
  // *instead of* plain `pnpm test` (once, instrumented — the suite is not
  // run twice). `collectCoverage` is deliberately not set here: that would
  // instrument every watch/dev run. If CI is added later, it must run the
  // same `test:coverage` command or the ratchet stays decorative there too.
  //
  // The test scripts also pin `TZ=Pacific/Midway` (see `package.json`): the
  // UTC-vs-local date tests require a negative-offset zone to be meaningful,
  // their preconditions fail loudly in UTC/positive-offset zones, and the
  // full suite was verified green under that zone before the pin was widened
  // from the dates suite to the whole coverage run.
  coverageThreshold: {
    global: {
      statements: 82,
      branches: 72,
      functions: 79,
      lines: 85,
    },
  },
  testMatch: ['<rootDir>/src/**/*.test.ts', '<rootDir>/src/**/*.test.tsx'],
};
