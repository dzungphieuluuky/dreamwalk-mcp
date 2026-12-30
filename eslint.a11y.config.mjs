import tseslint from 'typescript-eslint';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  {
    ignores: [
      '**/dist/**',
      '**/build/**',
      '**/node_modules/**',
      'packages/ui-glass/src/components/liquid-glass/**',
    ],
  },
  {
    files: ['pages/**/*.{jsx,tsx}', 'packages/ui-cards/**/*.{jsx,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      'jsx-a11y': jsxA11y,
      'react-hooks': reactHooks,
    },
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      'react-hooks/rules-of-hooks': 'error',
    },
    linterOptions: {
      // Full lint config (eslint.config.ts) checks unused directives for all rules;
      // this scoped config runs only jsx-a11y + react-hooks.
      reportUnusedDisableDirectives: 'off',
    },
  },
];
