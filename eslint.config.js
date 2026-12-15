// https://docs.expo.dev/guides/using-eslint/
const expoConfig = require('eslint-config-expo/flat');
const prettierConfig = require('eslint-config-prettier');

module.exports = [
  ...expoConfig,
  {
    ignores: ['dist/*', 'node_modules/*', '.expo/*', 'coverage/*', 'android/*', 'ios/*'],
  },
  prettierConfig,
  {
    rules: {
      // Error-grade: `pnpm lint` is kept clean with no warnings, and a rule
      // that only warns fails to fail, which is how a console.log ships. `warn`/`error` stay allowed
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
