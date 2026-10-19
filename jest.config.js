/** @type {import('jest').Config} */
module.exports = {
  preset: 'jest-expo',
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
  testMatch: ['<rootDir>/src/**/*.test.ts', '<rootDir>/src/**/*.test.tsx'],
};
