// https://docs.expo.dev/guides/using-eslint/
const expoConfig = require('eslint-config-expo/flat');
const prettierConfig = require('eslint-config-prettier');

module.exports = [
  ...expoConfig,
  {
    // `.gauntlet-compliance.js` is a local workflow-harness artefact: it is
    // gitignored (see `.gitignore`) and is not app code. ESLint does not read
    // `.gitignore`, so it is ignored here explicitly — otherwise `pnpm lint`
    // fails on a file nobody committed, and a red lint trains people to
    // ignore a red lint.
    ignores: ['dist/*', 'node_modules/*', '.expo/*', 'coverage/*', '.gauntlet*.js'],
  },
  prettierConfig,
  {
    rules: {
      // Error-grade, and the repo keeps it that way. The docs claim
      // `pnpm lint` is clean *with no warnings* (RELEASE-CHECKLIST §0,
      // PERFORMANCE.md, AUTONOMOUS_STATUS.md's baseline row), and a rule that
      // only warns cannot back a claim like that — it is a rule that fails to
      // fail, which is how a console.log ships. `warn`/`error` stay allowed
      // because the spec builds a `console.error` contrast gate into
      // tokens.ts and a generator script's job is to say what it wrote.
      'no-console': ['error', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error',
    },
  },
  {
    // Build-time Node scripts. They are not React Native code, so the globals
    // the Expo/RN config provides (`Buffer` among them) are absent and
    // `no-undef` fires on correct code. Declaring the Node environment is the
    // fix; silencing `no-undef` or adding `/* eslint-disable */` per line would
    // hide real typos in a file that writes the app's icon assets.
    files: ['scripts/**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
        console: 'readonly',
        process: 'readonly',
        __dirname: 'readonly',
        require: 'readonly',
        module: 'writable',
      },
    },
    rules: {
      // A generator script's whole job is to say what it wrote.
      'no-console': 'off',
    },
  },
  {
    // `jest.mock` factories are not hoisted, so they cannot use static `import`
    // — the CommonJS form is required by Jest, not a style preference. The
    // test environment also needs `Buffer`/`process` and is allowed to log.
    files: ['jest.setup.ts', '**/*.test.ts', '**/*.test.tsx', 'src/testing/**'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
        console: 'readonly',
        process: 'readonly',
        jest: 'readonly',
        global: 'readonly',
      },
    },
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
];
